import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { example } from '../tools/init.mjs';
import { controlFiles } from '../tools/swarm/sandbox.mjs';

// The Node runner refuses nested test sessions. Invoke the adapter as a standalone program.
async function inspectTest(file, cwd, ...options) {
  const script = `import { inspectTest } from '${new URL('../tools/testing.mjs', import.meta.url)}';
    const result = await inspectTest(...JSON.parse(process.argv[2]));
    console.log(JSON.stringify(result ?? null));`;
  const entry = join(cwd, 'inspect.mjs');
  writeFileSync(entry, script);
  const result = spawnSync(process.execPath, [
    entry, JSON.stringify([file, cwd, ...options]),
  ], { encoding: 'utf8', env: { PATH: process.env.PATH, TMPDIR: tmpdir() } });
  if (result.status !== 0) throw Error(result.stderr);
  return JSON.parse(result.stdout);
}

const file = 'tests/words.test.mjs';
const lib = 'src/words.mjs';
const prefix = "import test from 'node:test'; import assert from 'node:assert/strict';\n";
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'swarm-verification-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, code) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), code);
  };
  return { root, put };
}

test('a base control can detect a new module, new named export or fixed runtime error', async (t) => {
  const { root, put } = fixture(t);
  const alias = join(root, 'alias');
  symlinkSync(root, alias, 'dir');
  put(file, prefix + "import {count} from '../src/words.mjs';\n" +
    "test('blank', () => assert.equal(count(null), 0));");
  const detect = () => inspectTest(file, alias, true, [lib]);
  assert.match(await detect(), /src\/words.mjs/);
  put(lib, 'export const noop = () => {};');
  assert.match(await detect(), /count/);
  put(lib, 'export const count = (text) => text.length;');
  assert.equal(await detect(), 'blank');
  // A mutation must still fail through an assertion.
  await assert.rejects(inspectTest(file, root, true), /setup/);
  put(lib, 'export const count = (text) => text?.length ?? 0;');
  await inspectTest(file, root);
  await assert.rejects(detect(), /passed/);
});

test('unrelated imports, errors in setup, empty files, hook failures and skips never count', async (t) => {
  const { root, put } = fixture(t);
  put(lib, "export function count() {throw Error('crash')}");
  put('src/other.mjs', 'export const other = 1;');
  for (const code of [
    '', "import '../src/unrelated.mjs'", "import {wrong} from '../src/other.mjs'",
    "import {count} from '../src/words.mjs'; count()",
    "import {count} from '../src/words.mjs'; test.before(count); test('case', () => {})",
    "test.skip('skip', () => {}); test('bad', () => assert.fail())",
    "test.todo('todo'); test('bad', () => assert.fail())",
  ]) {
    put(file, prefix + code);
    await assert.rejects(inspectTest(file, root, true, [lib]), /setup|Missing test/);
  }
  // An unconditional throw already fails the candidate and cannot reach the base comparison.
  put(file, prefix + "test('case', () => { throw Error('bad setup') })");
  await assert.rejects(inspectTest(file, root), /setup/);
  await assert.rejects(inspectTest(file, root, true), /setup/);
  put(file, '');
  await assert.rejects(inspectTest(file, root), /Missing test/);
});

test('test discovery reports every unsupported location even alongside supported tests', (t) => {
  const { root, put } = fixture(t);
  const run = () => spawnSync(process.execPath, [resolve('tools/testing.mjs')], {
    cwd: root, encoding: 'utf8',
  });
  const missed = ['tests/a.spec.js', 'tests/a.test.ts', 'test/a.test.js', 'src/a.test.js'];
  for (const name of missed) put(name, "throw Error('should be detected');");
  for (const mixed of [false, true]) {
    if (mixed) put(file, prefix + "test('works', () => {});");
    const result = run();
    assert.notEqual(result.status, 0);
    for (const name of missed) assert.ok(result.stderr.includes(name), result.stderr);
  }
});

test('the base keeps test helpers and data but never new production code', () => {
  const tests = { [file]: 'test', 'tests/cases.js': 'helper', 'tests/data/cases.json': '[]' };
  const changed = { [lib]: 'implementation', ...tests };
  assert.deepEqual(controlFiles(example, changed), tests);
  assert.deepEqual(controlFiles({ automation: { control: 'mutant' } }, changed), changed);
});

test('a CommonJS control recognizes only a module added by this task', async (t) => {
  const { root, put } = fixture(t);
  const alias = join(root, 'alias');
  symlinkSync(root, alias, 'dir');
  const cjs = 'tests/new.test.cjs';
  const added = 'src/new.cjs';
  put(cjs, "const {test} = require('node:test'); const count = require('../src/new.cjs');\n" +
    "require('node:assert/strict').equal(process.argv.length, 2);\n" +
    "test('works', () => require('node:assert/strict').equal(count(), 1));");
  await assert.rejects(inspectTest(cjs, root, true, ['src/different.cjs']), /setup/);
  assert.match(await inspectTest(cjs, alias, true, [added]), /src\/new.cjs/);
  put(added, 'module.exports = () => 1;');
  await inspectTest(cjs, root);
});

test('a missing module or export must be exercised inside a named test', async (t) => {
  for (const existing of [false, true]) {
    const { root, put } = fixture(t);
    const keep = 'export function keep() { return 7; }\n';
    if (existing) put(lib, keep);
    const old = existing
      ? "import {keep} from '../src/words.mjs'; test('existing',()=>assert.equal(keep(),7));\n"
      : '';
    const imports = prefix + old + "import {slug} from '../src/words.mjs';\n";
    for (const body of ['', "assert.equal(typeof slug,'function')"]) {
      put(file, imports + `test('empty',()=>{ ${body} });`);
      await assert.rejects(inspectTest(file, root, true, [lib]), /passed|exercise/);
    }
    put(file, imports + "slug(); test('setup',()=>{});");
    await assert.rejects(inspectTest(file, root, true, [lib]), /setup/);
    put(file, imports + "test('real',()=>assert.equal(slug('A B'),'a-b'));");
    assert.match(await inspectTest(file, root, true, [lib]), /real/);
    put(lib, keep + "export const slug = s => s.toLowerCase().replace(' ','-');");
    await inspectTest(file, root);
  }
});

test('missing class methods, result fields and CommonJS exports count only in named base tests', async (t) => {
  const { root, put } = fixture(t);
  put(lib, 'export class Counter {} export const stats = () => ({});');
  for (const expr of ["new Counter('a\\nb').lines()", "stats('a\\nb').lines.length"]) {
    put(file, prefix + "import {Counter,stats} from '../src/words.mjs';\n" +
      `test('lines', () => assert.equal(${expr}, 2));`);
    assert.equal(await inspectTest(file, root, true, [lib]), 'lines');
    await assert.rejects(inspectTest(file, root, true), /setup/);
  }
  const calc = 'src/calc.cjs';
  const cjs = 'tests/calc.test.cjs';
  put(calc, 'exports.add = (a,b) => a+b;');
  put(cjs, "const test=require('node:test'); const {sub}=require('../src/calc.cjs');\n" +
    "test('subtraction',()=>require('node:assert/strict').equal(sub(2,1),1));");
  assert.equal(await inspectTest(cjs, root, true, [calc]), 'subtraction');
  const imports = prefix + "import {add,sub} from '../src/calc.cjs';\n" +
    "test('existing',()=>assert.equal(add(3,4),7));\n";
  put(file, imports + "test('subtraction',()=>assert.equal(sub(3,1),2));");
  assert.match(await inspectTest(file, root, true, [calc]), /subtraction/);
  put(file, imports + "test('empty',()=>{});");
  await assert.rejects(inspectTest(file, root, true, [calc]), /passed|exercise/);
});

test('only a failure inside a named test counts for a new constructor', async (t) => {
  const { root, put } = fixture(t);
  const imports = prefix + "import {Cart} from '../src/words.mjs';\n";
  const detect = () => inspectTest(file, root, true, [lib]);
  put(file, imports + "let cart; test.beforeEach(() => { cart = new Cart(); });\n" +
    "test('empty cart', () => assert.equal(cart.size, 0));");
  await assert.rejects(detect(), /setup/);
  put(file, imports + "test('empty cart', () => assert.equal(new Cart().size, 0));");
  assert.match(await detect(), /empty cart/);
  put(lib, 'export class Cart { size = 0; }');
  await inspectTest(file, root);
});

test('a base comparison rejects timeouts and a stub cannot conceal a setup failure or skip', async (t) => {
  const { root, put } = fixture(t);
  for (const body of [
    "test('slow',{timeout:10},()=>new Promise(r=>setTimeout(r,80)));",
    "test.skip('later',()=>{}); test('case',()=>count());",
    "test.before(()=>count()); test('case',()=>{});",
    "throw Error('setup');",
  ]) {
    put(file, prefix + "import {count} from '../src/words.mjs';\n" + body);
    await assert.rejects(inspectTest(file, root, true, [lib]), /setup/);
  }
});

test('multiple missing exports and extensionless CommonJS imports still need a failing case', async (t) => {
  const { root, put } = fixture(t);
  const imports = prefix + "import run,{count,prepare} from '../src/words.mjs';\n";
  put(file, imports + "test('types',()=>[run,count,prepare].forEach(f=>assert.equal(typeof f,'function')));");
  await assert.rejects(inspectTest(file, root, true, [lib]), /passed/);
  put(file, imports + "test('real',()=>assert.equal(count(prepare('a b')),2));");
  assert.match(await inspectTest(file, root, true, [lib]), /real/);
  const cjs = 'tests/calc.test.cjs';
  const base = "const test=require('node:test'); const {sub}=require('../src/calc');\n";
  put(cjs, base + "test('type',()=>require('node:assert/strict').equal(typeof sub,'function'));");
  await assert.rejects(inspectTest(cjs, root, true, ['src/calc.js']), /passed/);
  put(cjs, base + "test('real',()=>require('node:assert/strict').equal(sub(3,1),2));");
  assert.match(await inspectTest(cjs, root, true, ['src/calc.js']), /real/);
});

test('checking only the type of a namespace or CommonJS property does not prove behavior', async (t) => {
  const { root, put } = fixture(t);
  const cjs = 'src/calc.cjs';
  put(cjs, 'exports.add = (a,b) => a+b;');
  for (const [path, statement] of [
    [lib, "import * as api from '../src/words.mjs';"],
    [cjs, "import {createRequire} from 'node:module'; const api=createRequire(import.meta.url)('../src/calc.cjs');"],
  ]) {
    const type = prefix + statement + "\ntest('type',()=>assert.equal(typeof api.count, 'function'));";
    put(file, type);
    await assert.rejects(inspectTest(file, root, true, [path]), /passed|exercise/);
    put(file, type + "\ntest('behavior',()=>assert.equal(api.count('three'),1));");
    assert.match(await inspectTest(file, root, true, [path]), /behavior/);
  }
});
