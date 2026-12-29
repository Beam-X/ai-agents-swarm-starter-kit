import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { issueText } from '../agents/plan.mjs';
import { example } from '../tools/init.mjs';
import { clean, directory, git, halfway, keepIgnored, read, save } from '../tools/swarm/evidence.mjs';
import { ready } from './fixture.mjs';

const head = (root) => git(root, 'rev-parse', 'HEAD').trim();
const text = (file) => readFileSync(file, 'utf8');
const executable = (file, code) => writeFileSync(file, code, { mode: 0o700 });
const id = example.id;

async function checkout(t, task = example) {
  const root = ready(t);
  if (task !== example) {
    writeFileSync(join(root, 'agents/queue.json'), JSON.stringify([task]));
    git(root, 'commit', '-am', 'Review the task');
    git(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
  }
  const dir = directory(root);
  // Import the configured copy so subprocesses and the supervisor read the same queue.
  const load = (name) => import(pathToFileURL(join(root, 'tools', name + '.mjs')));
  const delivery = await load('swarm/delivery');
  const supervisor = await load('swarm/supervisor');
  const { options, ports } = await load('rehearsal');
  const services = { ...ports(), verify: async () => ({ ok: true }) };
  const job = () => read(supervisor.jobFile(dir, id));
  const run = () => supervisor.supervise(root, options, services);
  return { root, dir, delivery, supervisor, services, job, run };
}

// Only local Git transports are allowed. The fake SSH executable always selects the fixture.
function remote(t, root) {
  const base = join(root, '..');
  const bare = join(base, 'origin.git');
  git(root, 'init', '--bare', bare);
  git(root, 'push', bare, 'develop');
  git(root, 'remote', 'add', 'origin', 'git@github.com:example/words.git');
  const bin = join(base, 'bin');
  mkdirSync(bin);
  executable(join(bin, 'local-ssh'), `#!/bin/sh
case "$*" in
  *git-upload-pack*) exec git upload-pack "$LOCAL_ORIGIN" ;;
  *git-receive-pack*) exec git receive-pack "$LOCAL_ORIGIN" ;;
  *) exit 2 ;;
esac
`);
  executable(join(bin, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const [action, op, ...args] = process.argv.slice(2);
const file = name => process.env.FAKE_API + '/' + name;
if (action === 'api' && op === 'repos/example/words/issues/1')
  console.log(fs.readFileSync(file('issue.json'), 'utf8'));
else if (action === 'pr' && op === 'list') console.log(fs.readFileSync(file('prs.json'), 'utf8'));
else if (action === 'pr' && op === 'create') {
  fs.appendFileSync(file('created'), JSON.stringify(args) + '\\n');
  console.log('https://github.com/example/words/pull/42');
} else process.exit(2);
`);
  for (const [key, value] of Object.entries({
    PATH: bin + ':' + process.env.PATH, LOCAL_ORIGIN: bare, FAKE_API: bin,
    GIT_SSH_COMMAND: 'local-ssh', GIT_SSH_VARIANT: 'ssh', GIT_ALLOW_PROTOCOL: 'ssh:file',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  })) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  const [title, body] = issueText(example).split(/\n\n(.*)/s);
  const issue = (fields = {}) => save(join(bin, 'issue.json'), {
    number: 1, title, body, state: 'open', ...fields,
  });
  const prs = (rows) => save(join(bin, 'prs.json'), rows);
  issue();
  prs([]);
  return { bare, issue, title, body, prs, created: join(bin, 'created') };
}

test('publication pins the issue, develop, review and branch and reuses only the exact PR', async (t) => {
  const { root, delivery, services, run, job } = await checkout(t);
  const { bare, issue, title, body, prs, created } = remote(t, root);
  services.checkIssue = delivery.checkIssue;
  await run();
  const saved = job();
  const { commit, lease, base } = saved;
  const ref = 'refs/heads/' + lease.branch;
  const publish = (overrides = {}) => delivery.publish(root, example, { ...saved, ...overrides });
  for (const bad of [{ number: 2 }, { title: 'other' }, { state: 'closed' }, { pull_request: {} }]) {
    issue(bad);
    assert.throws(() => delivery.checkIssue(root, example), /matching open/);
  }
  issue({ body: 'Missing acceptance and scope' });
  assert.throws(() => delivery.checkIssue(root, example), /disagrees/);
  issue({ title: title + ' (new request)' });
  assert.throws(() => publish(), /issue changed/);
  issue({ body: body + '\nAn extra requirement' });
  assert.throws(() => publish(), /issue changed/);
  issue();
  assert.throws(() => publish({ reviewed: 'unverified' }), /revisions must match/);
  assert.throws(() => publish({ review: { decision: 'revise' } }), /revisions must match/);
  assert.throws(() => publish({ commit: base }), /revisions must match/);
  assert.equal(git(bare, 'branch', '--list', lease.branch), '');
  git(bare, 'update-ref', ref, base);
  assert.throws(() => publish(), /Another push owns/);
  assert.equal(git(bare, 'rev-parse', ref).trim(), base);
  assert.equal(existsSync(created), false);
  git(bare, 'update-ref', '-d', ref, base);
  const url = publish();
  assert.equal(git(bare, 'rev-parse', ref).trim(), commit);
  assert.equal(git(bare, 'rev-parse', 'develop').trim(), base);
  const args = JSON.parse(text(created));
  const arg = (key) => args[args.indexOf(key) + 1];
  assert.equal(arg('--head'), lease.branch);
  assert.equal(arg('--base'), 'develop');
  assert.match(arg('--body'), /^Refs #1\n/);
  assert.ok(arg('--body').includes(saved.proof.receipt));
  const open = { url, headRefOid: commit, baseRefName: 'develop', state: 'OPEN' };
  prs([{ ...open, headRefOid: base }]);
  assert.throws(() => publish(), /previous PR/);
  prs([open]);
  assert.equal(publish(), url);
  assert.equal(text(created).trim().split('\n').length, 1);
  const next = git(root, 'commit-tree', 'HEAD^{tree}', '-p', base, '-m', 'Upstream change').trim();
  git(root, 'push', bare, next + ':refs/heads/develop');
  assert.throws(() => publish(), /develop moved/);
});

test('publication requires the retirement reason on the issue and carries it into the PR', async (t) => {
  const retirement = {
    path: 'tests/words.test.mjs',
    name: 'extra spaces and empty input do not add words',
    reason: 'The new contract separates whitespace and blank-input examples.',
  };
  const task = { ...example, retiredTests: [retirement] };
  const { root, delivery, services, run, job } = await checkout(t, task);
  const { issue, created } = remote(t, root);
  const [, body] = issueText(task).split(/\n\n(.*)/s);
  issue({ body: body.replace(retirement.reason, '') });
  assert.throws(() => delivery.checkIssue(root, task), /disagrees/);
  issue({ body });
  services.checkIssue = delivery.checkIssue;
  await run();
  delivery.publish(root, task, job());
  const args = JSON.parse(text(created));
  const pr = args[args.indexOf('--body') + 1];
  assert.ok(pr.includes(retirement.name));
  assert.ok(pr.includes(retirement.reason));
});

test('the verified commit never invokes project hooks on the host', async (t) => {
  const { root, run, job } = await checkout(t);
  const hooks = join(root, '.git', 'test-hooks');
  mkdirSync(hooks);
  git(root, 'config', 'core.hooksPath', hooks);
  for (const hook of ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit'])
    executable(join(hooks, hook), '#!/bin/sh\ntouch "$(dirname "$0")/ran"\nexit 1\n');
  await run();
  assert.equal(existsSync(join(hooks, 'ran')), false);
  assert.equal(job().phase, 'ready');
});

test('unaccepted worktree edits stop commit, replay and publication without changing the file', async (t) => {
  const { root, run, job, delivery } = await checkout(t);
  await run();
  const saved = job();
  const file = join(saved.lease.path, 'src/words.mjs');
  const edit = text(file) + '// unreviewed\n';
  writeFileSync(file, edit);
  for (const check of [delivery.intact, delivery.untouched, delivery.exactCandidate]) {
    assert.throws(() => check(root, example, saved), /differs from the accepted work/);
    assert.equal(text(file), edit);
  }
});

test('retry archives a blocked job and a replay conflict leaves the accepted branch intact', async (t) => {
  const { root, dir, supervisor, run, job, services } = await checkout(t);
  const respond = services.subscription;
  services.subscription = async () => JSON.stringify({ blocked: 'Missing requirement' });
  await assert.rejects(run(), /needs attention/);
  assert.equal(job().phase, 'blocked');
  supervisor.retry(root, id);
  const archive = join(dir, 'archive');
  assert.equal(read(join(archive, readdirSync(archive)[0])).phase, 'blocked');
  assert.equal(job().phase, 'discover');
  assert.equal(job().discoveryAttempts, 0);
  services.subscription = respond;
  await run();
  const { lease, commit } = job();
  assert.throws(() => supervisor.retry(root, id), /Only a blocked/);
  const file = join(root, 'src/words.mjs');
  writeFileSync(file, text(file).replace('text.split', 'text.trim().split'));
  git(root, 'commit', '-am', 'Conflicting upstream change');
  git(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
  await assert.rejects(run(), /needs attention/);
  assert.match(job().lastError, /conflicts with this branch/);
  assert.equal(head(lease.path), commit);
  assert.equal(git(lease.path, 'branch', '--show-current').trim(), lease.branch);
  assert.ok(clean(lease.path));
});

test('interrupted updates report recovery and ignored files survive an incoming tracked path', (t) => {
  const root = ready(t);
  const lease = { path: root, branch: 'develop' };
  const before = head(root);
  assert.equal(halfway(lease, before), undefined);
  const local = join(root, 'settings.local');
  writeFileSync(local, 'Incoming');
  git(root, 'add', '-f', 'settings.local');
  git(root, 'commit', '-m', 'Upstream tracks this file');
  const next = head(root);
  git(root, 'switch', '-c', 'previous', before);
  writeFileSync(local, 'Local settings');
  assert.throws(() => keepIgnored(root, next), /overwrite ignored.*settings.local/);
  assert.equal(text(local), 'Local settings');
  // Simulate an interrupted operation with an unrelated untracked file.
  writeFileSync(join(root, 'notes.txt'), 'Keep me');
  writeFileSync(join(root, '.git', 'MERGE_HEAD'), next + '\n');
  const stopped = halfway({ path: root, branch: 'previous' }, next);
  assert.equal(stopped.code, 'HALFWAY');
  assert.match(stopped.message, /notes.txt.*git merge --quit/);
  assert.equal(text(join(root, 'notes.txt')), 'Keep me');
});

test('both the supervisor and dispatcher reject a fourth unrelated worktree', async (t) => {
  const { root, dir, run, services, delivery, job } = await checkout(t);
  for (let i = 0; i < 3; i++)
    save(join(dir, '..', 'swarm-leases', `JOB-${i}.json`), { id: `JOB-${i}`, scope: `src/other${i}` });
  let calls = 0;
  services.subscription = () => { calls++; throw Error('Must not dispatch'); };
  await assert.rejects(run(), /needs attention/);
  assert.equal(calls, 0);
  assert.equal(job(), undefined);
  assert.throws(() => delivery.agent(root, 'start', id), /Three active/);
});
