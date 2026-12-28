import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { issueText, plan } from '../agents/plan.mjs';
import { example } from '../tools/init.mjs';
import { git } from '../tools/swarm/evidence.mjs';
import { invoke, ok, ready } from './fixture.mjs';

const path = 'tests/words.test.mjs';
const source = 'src/words.mjs';
const old = 'extra spaces and empty input do not add words';
const change = { path, name: old, reason: 'Blank input now returns one per the new contract.' };
const broken = 'export const countWords = s => s.trim() ? s.trim().split(/\\s+/).length : 1;\n';
const tab = "test('tabs', () => assert.equal(countWords('a\\tb'), 2));\n";
const load = (root, path) => readFileSync(join(root, path), 'utf8');

function stage(root, mode, files = {}, options = {}) {
  writeFileSync(join(root, 'stage.mjs'), `
    import { check } from './tools/swarm/check-candidate.mjs';
    await check(JSON.parse(process.argv[2]));`);
  return invoke(root, 'stage.mjs', JSON.stringify({ id: example.id, mode, files, ...options }));
}

function smokeJob(root) {
  const script = `
    import {smokeJob} from './tools/swarm/sandbox.mjs';
    console.log(JSON.stringify(smokeJob('.', 'HEAD', 'issue/1-words-01', 'HEAD^')));`;
  const smoke = invoke(root, '--input-type=module', '-e', script);
  ok(smoke);
  return JSON.parse(smoke.stdout);
}

test('replacing tests cannot hide a removed case or a weakened assertion', (t) => {
  for (const action of ['delete', 'weaken', 'rename']) {
    const root = ready(t);
    const original = load(root, path);
    let next = original.slice(0, original.indexOf("test('extra"));
    if (action === 'weaken') next += `test('${old}', () => assert.ok(true));\n`;
    if (action === 'rename') next = original.replace(old, 'new name');
    const result = stage(root, 'verify', {
      [source]: action === 'rename' ? broken.replace(': 1;', ': 0;') : broken,
      [path]: next + tab,
    });
    assert.notEqual(result.status, 0, action);
    assert.ok(result.stderr.includes(old), result.stderr);
  }
});

test('only an explicit planned test change with an issue reason can retire a case', (t) => {
  const root = ready(t);
  const task = { ...example, retiredTests: [change] };
  assert.ok(issueText(task).includes(change.reason));
  const state = { accepted: {}, blocked: {} };
  for (const bad of [{ reason: '' }, { path: 'tests/other.test.js' }, { name: '' }])
    assert.throws(() => plan([{ ...task, retiredTests: [{ ...change, ...bad }] }], state), /retired/);
  writeFileSync(join(root, 'agents/queue.json'), JSON.stringify([task]));
  const original = load(root, path);
  const next = original.slice(0, original.indexOf("test('extra")) + tab;
  const unused = stage(root, 'verify', {
    [source]: broken.replace(': 1;', ': 0;'), [path]: original + tab,
  });
  assert.notEqual(unused.status, 0);
  assert.match(unused.stderr, /Unused test retirement/);
  ok(stage(root, 'verify', { [source]: broken, [path]: next }));
});

function renamedExport(t) {
  const root = ready(t);
  const keep = load(root, source);
  const cases = load(root, path);
  const retirement = { path, name: 'counts lines', reason: 'Use lineCount as the public API for line totals.' };
  const original = cases + "import {countLines} from '../src/words.mjs';\n" +
    "test('counts lines', () => assert.equal(countLines('a\\nb'), 2));\n";
  const files = {
    [source]: keep + "export const lineCount = text => text.split('\\n').length;\n",
    [path]: cases + "import {lineCount} from '../src/words.mjs';\n" +
      "test('line total', () => assert.equal(lineCount('a\\nb'), 2));\n",
  };
  writeFileSync(join(root, source), files[source].replace('lineCount', 'countLines'));
  writeFileSync(join(root, path), original);
  writeFileSync(join(root, 'agents/queue.json'), JSON.stringify([{ ...example, retiredTests: [retirement] }]));
  return { root, original, files };
}

test('a reviewed export rename preserves original case names and control diagnostics', (t) => {
  const { root, original, files } = renamedExport(t);
  ok(invoke(root, '--test', path));
  const changed = [source];
  // On the base, the new test must exercise the replacement function.
  const control = stage(root, 'control', { [path]: files[path] }, { changed });
  ok(control);
  assert.match(control.stdout, /line total.*#lineCount/);
  writeFileSync(join(root, path), original);
  ok(stage(root, 'verify', files, { changed }));
  assert.equal(load(root, source), files[source]);
});

test('CI replays approved removals even when a mutation keeps the new code in place', (t) => {
  const { root, files } = renamedExport(t);
  const [task] = JSON.parse(load(root, 'agents/queue.json'));
  task.automation.control = 'extra-line';
  writeFileSync(join(root, 'agents/queue.json'), JSON.stringify([task]));
  writeFileSync(join(root, 'agents/mutations.json'), JSON.stringify({
    'extra-line': { path: source, find: "split('\\n').length", replace: "split('\\n').length + 1" },
  }));
  git(root, 'commit', '-am', 'Assign the rename and a line count mutation');
  for (const [file, text] of Object.entries(files)) writeFileSync(join(root, file), text);
  git(root, 'commit', '-am', 'Rename the public function');
  const job = smokeJob(root);
  assert.deepEqual(job.control, {});
  assert.deepEqual(job.changed, [source]);
  ok(stage(root, 'verify', job.files, { changed: job.changed, originalTests: job.originalTests }));
  writeFileSync(join(root, path), files[path]);
  const control = stage(root, 'control', job.control, { changed: job.changed });
  ok(control);
  assert.match(control.stdout, /Detected defect in line total/);
});

test('a retirement covers only its original case and cannot excuse another broken export', (t) => {
  const { root, original, files } = renamedExport(t);
  const changed = [source];
  const result = stage(root, 'verify', {
    [source]: files[source].replace('return text.split', 'if (!text) return 1; return text.split'),
    [path]: files[path].replace("countWords(''), 0", "countWords(''), 1"),
  }, { changed });
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes(old), result.stderr);
  assert.doesNotMatch(result.stderr, /counts lines \(original case failed\)/);
  writeFileSync(join(root, path), original);
  writeFileSync(join(root, 'agents/queue.json'), JSON.stringify([example]));
  const unapproved = stage(root, 'verify', files, { changed });
  assert.notEqual(unapproved.status, 0);
  assert.match(unapproved.stderr, /setup/);
  assert.match(unapproved.stderr, /countLines/);
});

test('retirement stubs never apply to candidate tests, unrelated imports or setup failures', (t) => {
  const { root, original, files } = renamedExport(t);
  const changed = [source];
  const stale = stage(root, 'verify', {
    ...files, [path]: files[path] + "import {countLines} from '../src/words.mjs';",
  }, { changed });
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /setup/);
  for (const extra of ["import '../src/unrelated.mjs';", "countLines('before tests');"]) {
    writeFileSync(join(root, path), original + extra);
    const result = stage(root, 'verify', files, { changed });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /setup/);
  }
  for (const invalid of ['src/unrelated.mjs', path]) {
    const result = stage(root, 'verify', files, { changed: [invalid] });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Invalid implementation paths/);
  }
});

test('CI restores original tests for verification and preserves helper and fixture changes for control', (t) => {
  const root = ready(t);
  const helper = 'tests/cases.js';
  const data = 'tests/words.json';
  const task = { ...example, scope: [source, path, helper, data] };
  writeFileSync(join(root, 'agents/queue.json'), JSON.stringify([task]));
  git(root, 'commit', '-am', 'Assign fixtures');
  const before = load(root, path);
  const after = before.slice(0, before.indexOf("test('extra")) +
    "import {value} from './cases.js'; test('tabs', () => assert.equal(countWords(value), 2));\n";
  const files = {
    [source]: broken, [path]: after, [data]: '["a\\tb"]',
    [helper]: "import words from './words.json' with {type:'json'}; export const value=words[0];",
  };
  for (const [file, text] of Object.entries(files)) writeFileSync(join(root, file), text);
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'Change the counter');
  const job = smokeJob(root);
  assert.deepEqual(Object.keys(job.control), [source]);
  assert.deepEqual(job.originalTests, { [path]: before, [data]: null, [helper]: null });
  ok(stage(root, 'control', job.control));
  // Simulate a fresh container built with the merged candidate.
  writeFileSync(join(root, source), broken);
  const result = stage(root, 'verify', {}, { originalTests: job.originalTests });
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes(old), result.stderr);
});

test('the manual PR draft carries the planned reason and original test name', (t) => {
  const root = ready(t);
  const task = { ...example, retiredTests: [change] };
  writeFileSync(join(root, 'agents/queue.json'), JSON.stringify([task]));
  git(root, 'commit', '-am', 'Approve one changed requirement');
  git(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
  const script = `
    import {evidence, git, proofFile, save} from './tools/swarm/evidence.mjs';
    import {discovery} from './tools/rehearsal.mjs';
    import {approval} from './agents/discovery.mjs';
    import {queue} from './agents/plan.mjs';
    const packet = evidence('.', git('.', 'rev-parse', 'HEAD').trim(), queue[0]);
    const {proposal, review} = discovery(packet);
    save(proofFile('.', queue[0].id), approval(packet, proposal, review));`;
  ok(invoke(root, '--input-type=module', '-e', script));
  const lease = invoke(root, 'tools/agents.mjs', 'start', task.id);
  ok(lease);
  const work = JSON.parse(lease.stdout).path;
  writeFileSync(join(work, source), broken);
  writeFileSync(join(work, path), load(root, path).replace(old, 'replacement') + tab);
  git(work, 'commit', '-am', 'Implement the approved change (#1)');
  const draft = invoke(root, 'tools/agents.mjs', 'pr', task.id);
  ok(draft);
  assert.ok(draft.stdout.includes(old));
  assert.ok(draft.stdout.includes(change.reason));
});

test('a task can enable a skipped case but cannot skip a required case', (t) => {
  const root = ready(t);
  const original = load(root, path);
  const enabled = original + tab;
  const skipped = original + tab.replace("test('tabs'", "test.skip('tabs'");
  writeFileSync(join(root, path), skipped);
  ok(stage(root, 'verify', { [source]: broken.replace(': 1;', ': 0;'), [path]: enabled }));
  writeFileSync(join(root, path), enabled);
  const result = stage(root, 'verify', { [path]: skipped });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /skips/);
});

test('a thrown original case needs the same approval as a broken assertion', (t) => {
  const root = ready(t);
  const original = load(root, path);
  const files = {
    [source]: `export function countWords(s) {
      if (!s.trim()) throw new RangeError('blank input');
      return s.trim().split(/\\s+/).length;
    }`,
    [path]: original.slice(0, original.indexOf("test('extra")) + tab +
      "test('rejects blank input', () => assert.throws(() => countWords(''), RangeError));",
  };
  const rejected = stage(root, 'verify', files);
  assert.notEqual(rejected.status, 0);
  assert.ok(rejected.stderr.includes(old), rejected.stderr);
  const retirement = { ...change, reason: 'Blank input must raise a RangeError under the new rule.' };
  writeFileSync(join(root, 'agents/queue.json'), JSON.stringify([{ ...example, retiredTests: [retirement] }]));
  writeFileSync(join(root, path), original);
  ok(stage(root, 'verify', files));
});

test('helper comparisons tolerate previous skips, run each version once and catch new skips', (t) => {
  const root = ready(t);
  const helper = 'tests/settings.js';
  const task = { ...example, scope: [...example.scope, helper] };
  writeFileSync(join(root, 'agents/queue.json'), JSON.stringify([task]));
  writeFileSync(join(root, helper), 'export const skip = false;');
  writeFileSync(join(root, 'tests/other.test.mjs'), `
    import test from 'node:test';
    import {appendFileSync} from 'node:fs';
    import {skip} from './settings.js';
    appendFileSync('runs', 'x');
    test.skip('later', () => {});
    test.todo('pending');
    test('existing', {skip}, () => {});
  `);
  ok(stage(root, 'verify', { [helper]: 'export const skip = false; // updated' }));
  assert.equal(load(root, 'runs'), 'xx');
  const skipped = stage(root, 'verify', { [helper]: 'export const skip = true;' });
  assert.notEqual(skipped.status, 0);
  assert.match(skipped.stderr, /existing.*removed/);
});

test('an unrelated failure still prevents verification after a fixture change', (t) => {
  const root = ready(t);
  const helper = 'tests/settings.js';
  writeFileSync(join(root, 'agents/queue.json'), JSON.stringify([{ ...example, scope: [...example.scope, helper] }]));
  writeFileSync(join(root, 'tests/other.test.mjs'),
    "import test from 'node:test'; test('important',()=>{throw Error('wrong value')});");
  const result = stage(root, 'verify', { [helper]: 'export const value = true;' });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /important/);
});
