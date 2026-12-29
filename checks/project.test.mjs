import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { project, validRepo } from '../agents/config.mjs';
import { plan, scopeViolations } from '../agents/plan.mjs';
import { pullRequestIssue, checkSubjects, checkDiscovery } from '../agents/workflow.mjs';
import { cli, invoke, ok, ready, scratch } from './fixture.mjs';
import { example } from '../tools/init.mjs';
import { git } from '../tools/swarm/evidence.mjs';
import { clientArgs } from '../tools/swarm/clients.mjs';
import { controlFiles } from '../tools/swarm/sandbox.mjs';
import { checkOrigin } from '../tools/swarm/delivery.mjs';
import { mutate } from '../tools/mutations.mjs';

const empty = { accepted: {}, blocked: {} };
test('project settings and all queued work are valid', () => {
  for (const task of plan()) assert.ok(task.status);
  for (const value of [
    '../test',
    'repo',
    'org/repo#1',
    'org/.',
    'x/../y',
    'https://github.com/x/y',
  ])
    assert.equal(validRepo(value), false);
  for (const client of ['claude', 'codex']) {
    assert.ok(!clientArgs(client, 'default').includes('--model'));
    assert.ok(clientArgs(client, 'example-model').includes('example-model'));
  }
});

test('scoped automation rejects protected files, cycles and missing test coverage', (t) => {
  const previous = project.writableRoots;
  t.after(() => { project.writableRoots = previous; });
  project.writableRoots = ['src', 'tests'];
  assert.deepEqual(
    scopeViolations(['src/words.mjs', 'src/words.mjs.bak', 'src/../file'], example.scope),
    ['src/words.mjs.bak', 'src/../file'],
  );
  for (const scope of ['tools/cli.js', 'src/../secret', 'agents/queue.json', 'checks/helper.js'])
    assert.throws(() => plan([{ ...example, scope }], empty));
  const other = { ...example, id: 'OTHER-02', issue: 2, dependencies: [example.id] };
  assert.equal(plan([example, other], empty)[1].status, 'waiting');
  assert.equal(plan([example], empty, [{ id: other.id, scope: 'tests' }])[0].status, 'busy');
  assert.throws(() => plan([example, example], empty), /duplicate/);
  assert.throws(() => plan([{ ...example, dependencies: [other.id] }, other], empty), /cycle/);
  assert.throws(
    () => plan([{ ...example, automation: { ...example.automation, tests: [] } }], empty),
    /test/,
  );
  assert.throws(
    () => plan([{ ...example, automation: { ...example.automation, control: 'unknown' } }], empty),
    /mutation/,
  );
});

test('PR rules tie the issue to the branch, commits, receipt and release source', () => {
  const pr = {
    body: 'Refs #1\n\nDiscovery receipt ' + 'a'.repeat(64),
    base: { ref: 'develop' },
    head: { ref: 'issue/1-words-01' },
  };
  assert.equal(pullRequestIssue(pr), 1);
  checkDiscovery(example, pr);
  assert.throws(() => checkDiscovery(example, { ...pr, body: 'Refs #1' }), /receipt/);
  assert.throws(() => pullRequestIssue({ ...pr, body: 'Refs #2' }), /same issue/);
  assert.throws(() => checkSubjects(['Good (#1)', 'Other (#4)'], 1), /#1/);
  const release = {
    ...pr,
    base: { ref: 'main', repo: { full_name: 'x/y' } },
    head: { ref: 'develop', repo: { full_name: 'x/y' } },
  };
  assert.equal(pullRequestIssue(release), 1);
  assert.throws(() => pullRequestIssue({ ...release, head: pr.head }), /develop/);
});

test('setup refuses to overwrite a project file and live actions need explicit consent', (t) => {
  const root = scratch(t);
  mkdirSync(join(root, 'src'));
  const file = join(root, 'src', 'words.mjs');
  writeFileSync(file, 'keep me');
  assert.notEqual(cli(root, 'init', 'test/demo', '--example', '19').status, 0);
  assert.equal(readFileSync(file, 'utf8'), 'keep me');
  assert.equal(JSON.parse(readFileSync(join(root, 'agents/project.json'))).repository, null);
  ok(cli(root, 'init', 'test/demo'));
  assert.notEqual(cli(root, 'init', 'other/project').status, 0);
  git(root, 'init', '-b', 'develop');
  git(root, 'add', '.');
  git(
    root,
    '-c',
    'user.name=Demo',
    '-c',
    'user.email=demo@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-m',
    'Initial',
  );
  assert.match(cli(root, 'start').stderr, /--live/);
  assert.match(cli(root, 'discover', 'WORDS-01').stderr, /--live/);
});
test('fetch and push must point at the configured project', (t) => {
  const root = ready(t);
  const previous = project.repository;
  t.after(() => { project.repository = previous; });
  project.repository = 'example/words';
  git(root, 'remote', 'add', 'origin', 'git@github.com:example/words.git');
  checkOrigin(root);
  git(root, 'remote', 'set-url', '--push', 'origin', 'https://github.com/example/other.git');
  assert.throws(() => checkOrigin(root), /origin/);
});

test('replay verifies an unrelated merge without another model call and protects the approved diff', (t) => {
  const root = ready(t);
  ok(cli(root, 'inspect', 'WORDS-01'));
  const code = `
  import assert from 'node:assert/strict';
  import {supervise,jobFile} from './tools/swarm/supervisor.mjs';
  import {options,ports} from './tools/rehearsal.mjs';
  import {directory,git,read} from './tools/swarm/evidence.mjs';
  import {writeFileSync} from 'node:fs';
  const root=process.cwd();
  const job=()=>read(jobFile(directory(root),'WORDS-01'));
  const services=ports();
  await supervise(root,options,services);
  const previous=job();
  assert.equal(previous.phase,'ready');
  writeFileSync('docs/unrelated.md','Unrelated content');
  git(root,'add','docs/unrelated.md');
  git(root,'commit','-m','Unrelated edit');
  git(root,'update-ref','refs/remotes/origin/develop','HEAD');
  const next=git(root,'rev-parse','HEAD').trim();
  let verifications=0;
  services.subscription=()=>{throw Error('Unexpected model call')};
  const verify=services.verify;
  services.verify=(...args)=>{verifications++;return verify(...args)};
  await supervise(root,{resume:true},services);
  assert.equal(job().phase,'ready');
  assert.equal(job().base,next);
  assert.equal(job().verified,previous.verified);
  assert.equal(git(job().lease.path,'rev-parse','HEAD^').trim(),next);
  assert.equal(verifications,1);
 `;
  ok(invoke(root, '--input-type=module', '-e', code));
  const status = cli(root, 'status');
  ok(status);
  assert.equal(JSON.parse(status.stdout).tasks[0].phase, 'ready');
  ok(cli(root, 'report', 'WORDS-01'));
  ok(cli(root, 'close', 'WORDS-01'));
});

test('only tests travel into the base control and a mutation requires exactly one match', () => {
  const files = { 'src/words.mjs': 'code', 'tests/words.test.mjs': 'assertions' };
  assert.deepEqual(controlFiles(example, files), { 'tests/words.test.mjs': 'assertions' });
  assert.throws(() => mutate('aaa', { find: 'a', replace: 'b' }), /exactly one/);
  assert.equal(mutate('abc', { find: 'a', replace: 'b' }), 'bbc');
});
test('crashes, skipped tests and passing tests cannot satisfy the negative control', (t) => {
  const root = scratch(t);
  const script =
    "import {inspectTest} from './tools/testing.mjs'; await inspectTest('case.test.js','.',true);";
  writeFileSync(join(root, 'control.mjs'), script);
  const prefix = "import test from 'node:test'; import assert from 'node:assert/strict';\n";
  for (const code of [
    "test('crash',()=>{throw Error('bad setup')})",
    "test.skip('skip',()=>{})",
    "test('empty',()=>{})",
  ]) {
    writeFileSync(join(root, 'case.test.js'), prefix + code);
    assert.notEqual(invoke(root, 'control.mjs').status, 0);
  }
  writeFileSync(join(root, 'case.test.js'), prefix + "test('defect',()=>assert.equal(0,1))");
  ok(invoke(root, 'control.mjs'));
});

test('the PR checker evaluates all commits against the queue from the target', (t) => {
  const root = ready(t);
  const base = git(root, 'rev-parse', 'HEAD').trim();
  const rules = join(root, '..', 'rules');
  git(root, 'worktree', 'add', '--detach', rules, base);
  git(root, 'switch', '-c', 'issue/1-words-01');
  const file = join(root, '..', 'event.json');
  const evaluate = () => {
    const head = git(root, 'rev-parse', 'HEAD').trim();
    const pr = {
      body: 'Refs #1\n\nDiscovery receipt ' + 'a'.repeat(64),
      base: { ref: 'develop', sha: base },
      head: { ref: 'issue/1-words-01', sha: head },
    };
    writeFileSync(file, JSON.stringify({ pull_request: pr }));
    return spawnSync(process.execPath, [join(rules, 'tools/check-pr.mjs')], {
      cwd: root,
      env: { ...process.env, GITHUB_EVENT_PATH: file },
      encoding: 'utf8',
    });
  };
  writeFileSync(join(root, 'src/words.mjs'), 'export const countWords = () => 1;\n');
  git(root, 'commit', '-am', 'Feature (#1)');
  ok(evaluate());
  writeFileSync(join(root, 'agents/queue.json'), '[]\n');
  git(root, 'commit', '-am', 'Change setup (#1)');
  assert.match(evaluate().stderr, /outside the assigned/);
  git(root, 'restore', '--source=' + base, '--', 'agents/queue.json');
  git(root, 'commit', '-am', 'Put setup back (#1)');
  assert.match(evaluate().stderr, /outside the assigned/);
});

test('inspect flags oversized evidence and identifies the largest file before discovery', (t) => {
  const root = ready(t);
  writeFileSync(join(root, 'src/words.mjs'), '// ' + 'x'.repeat(54000));
  git(root, 'commit', '-am', 'Large source');
  const result = cli(root, 'inspect', 'WORDS-01');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Narrow the evidence.*src\/words.mjs.*54\d{3}/);
});

test('CommonJS projects can run the demo and configure the example without changing module type', (t) => {
  const root = scratch(t);
  const pkg = JSON.stringify({ type: 'commonjs', private: true });
  writeFileSync(join(root, 'package.json'), pkg);
  ok(cli(root, 'demo'));
  ok(cli(root, 'init', 'example/words', '--example', '1'));
  ok(invoke(root, 'tools/testing.mjs'));
  assert.equal(readFileSync(join(root, 'package.json'), 'utf8'), pkg);
});

test('unsupported Node versions fail both the CLI and direct verification scripts', (t) => {
  const root = scratch(t);
  writeFileSync(join(root, 'old.mjs'),
    "Object.defineProperty(process.versions, 'node', {value:'24.1.0'});\n");
  for (const script of ['swarm.mjs', 'tools/testing.mjs', 'tools/mutations.mjs']) {
    const result = invoke(root, '--import', './old.mjs', script);
    assert.notEqual(result.status, 0, script);
    assert.match(result.stderr, /Node.js 24\.2/);
  }
});

test('published tasks direct review fixes to the existing PR after the worktree closes', (t) => {
  const root = ready(t);
  const dir = join(root, '.git/agent-swarm/jobs');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'WORDS-01.json');
  const job = {
    id: 'WORDS-01', phase: 'published', pr: 'https://github.com/example/words/pull/42',
    lease: { branch: 'issue/1-words-01' },
  };
  writeFileSync(file, JSON.stringify(job));
  const result = cli(root, 'retry', job.id);
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes(job.pr));
  assert.match(result.stderr, /docs\/operations.md/);
  assert.deepEqual(JSON.parse(readFileSync(file)), job);
});

test('read-only discovery retains the full evidence budget without a coding handoff', (t) => {
  const root = ready(t);
  const task = { ...example, sources: ['src/words.mjs'], scope: 'read-only', role: 'researcher' };
  delete task.automation;
  writeFileSync(join(root, 'agents/queue.json'), JSON.stringify([task]));
  for (const size of [54_000, 86_000]) {
    writeFileSync(join(root, 'src/words.mjs'), 'x'.repeat(size));
    git(root, 'commit', '-am', 'Investigate a long source file');
    const result = cli(root, 'inspect', task.id);
    if (size < 85_000) ok(result);
    else {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /85000.*words\.mjs/);
    }
  }
});

test('otherTests reports only reviewed unsupported files and never hides runnable tests', (t) => {
  const root = scratch(t);
  const config = join(root, 'agents/project.json');
  const original = JSON.parse(readFileSync(config));
  const run = (otherTests) => {
    writeFileSync(config, JSON.stringify({ ...original, otherTests }));
    return invoke(root, 'tools/testing.mjs');
  };
  mkdirSync(join(root, 'legacy/test'), { recursive: true });
  mkdirSync(join(root, 'tests/web'), { recursive: true });
  const legacy = 'legacy/test/old.test.js';
  const web = 'tests/web/ui.spec.tsx';
  for (const path of [legacy, web]) writeFileSync(join(root, path), "throw Error('wrong runner');");
  assert.match(run().stderr, /legacy\/test\/old\.test\.js/);
  const reviewed = ['legacy/**', web];
  const excluded = run(reviewed);
  ok(excluded);
  assert.match(excluded.stdout, /2 .*otherTests/);
  assert.match(run(['legacy/**']).stderr, /tests\/web\/ui\.spec\.tsx/);
  writeFileSync(join(root, 'legacy.spec.js'), '');
  assert.match(run(reviewed).stderr, /legacy\.spec\.js/);
  writeFileSync(join(root, 'tests/web/live.test.mjs'), "throw Error('runnable test failed');");
  const failed = run(['legacy/**', 'legacy.spec.js', 'tests/web/**']);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stdout + failed.stderr, /runnable test failed/);
  for (const bad of [null, 'legacy/**', ['**'], ['../**'], ['legacy/../**'], ['/tmp/**'], ['*/**']])
    assert.match(run(bad).stderr, /otherTests/);
});
