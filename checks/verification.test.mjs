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
    "test('case', () => { throw Error('bad setup') })",
    "test.skip('skip', () => {}); test('bad', () => assert.fail())",
    "test.todo('todo'); test('bad', () => assert.fail())",
  ]) {
    put(file, prefix + code);
    await assert.rejects(inspectTest(file, root, true, [lib]), /setup|Missing test/);
  }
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
    "test('works', () => require('node:assert/strict').equal(count(), 1));");
  await assert.rejects(inspectTest(cjs, root, true, ['src/different.cjs']), /setup/);
  assert.match(await inspectTest(cjs, alias, true, [added]), /src\/new.cjs/);
  put(added, 'module.exports = () => 1;');
  await inspectTest(cjs, root);
});
