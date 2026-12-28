import { repository } from '../../agents/config.mjs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { digest } from '../../agents/discovery.mjs';
import { retirements, scopes } from '../../agents/plan.mjs';
import { taskBranch } from '../../agents/workflow.mjs';
import { candidate, changedPaths, gitPaths, whitespace } from './candidate.mjs';
import { failure } from './clients.mjs';
import { record } from './engine.mjs';
import {
  clean,
  contains,
  directory,
  git,
  halfway,
  keepIgnored,
  onBranch,
  read,
  reviewed,
  save,
  steadily,
} from './evidence.mjs';
import { usageLine } from './usage.mjs';

function gh(root, ...args) {
  return execFileSync('gh', args, {
    cwd: root,
    timeout: 30000,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' },
  });
}
export function checkOrigin(root) {
  for (const flags of [[], ['--push']]) {
    const url = git(root, 'remote', 'get-url', '--all', ...flags, 'origin').trim();
    const owner = url.match(
      /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w.-]+?)(?:\.git)?$/i,
    )?.[1];
    if (owner?.toLowerCase() !== repository().toLowerCase())
      throw Error(
        'Expected exactly one GitHub origin matching agents/project.json for fetch and push',
      );
  }
}
export function checkIssue(root, task, expected) {
  const repo = repository();
  const issue = JSON.parse(gh(root, 'api', `repos/${repo}/issues/${task.issue}`));
  if (
    issue.number !== task.issue ||
    issue.pull_request ||
    issue.state !== 'open' ||
    !issue.title.startsWith(`[${task.id}]`)
  )
    throw Error('Task requires a matching open GitHub issue');
  const required = [task.objective, task.evidence, ...retirements(task)];
  if (task.scope !== 'read-only') required.push(...scopes(task.scope).map((path) => `\`${path}\``));
  if (!required.every((part) => issue.body?.includes(part)))
    throw Error('GitHub issue disagrees with the reviewed outcome, acceptance criteria or scope');
  const current = digest([issue.title, issue.body]);
  if (expected && expected !== current)
    throw Error('GitHub issue changed. Reconcile the queue before proceeding.');
  return current;
}
export function checkBase(root, base) {
  if (
    git(root, 'branch', '--show-current').trim() !== 'develop' ||
    git(root, 'rev-parse', 'HEAD').trim() !== base ||
    git(root, 'rev-parse', 'refs/remotes/origin/develop').trim() !== base ||
    !clean(root)
  )
    throw Error('Use a clean dispatcher on develop at the pinned origin/develop revision');
}
function fetchDevelop(root) {
  checkOrigin(root);
  git(
    root,
    'fetch',
    '--no-tags',
    '--no-recurse-submodules',
    'origin',
    'refs/heads/develop:refs/remotes/origin/develop',
  );
  return git(root, 'rev-parse', 'refs/remotes/origin/develop').trim();
}
export function refresh(root, base) {
  if (fetchDevelop(root) !== base) throw failure('MOVED', 'develop moved. Resume on the new base.');
  checkBase(root, base);
}
// Fast-forward the dispatcher. The caller restarts, because the queue and rules may have changed.
export function sync(root) {
  const before = git(root, 'rev-parse', 'HEAD').trim();
  const next = fetchDevelop(root);
  if (next === before) return false;
  if (git(root, 'branch', '--show-current').trim() !== 'develop' || !clean(root))
    throw Error('Use a clean dispatcher on develop');
  keepIgnored(root, next);
  const checkout = { path: root, branch: 'develop' };
  onBranch(checkout);
  try {
    git(root, 'merge', '--ff-only', next);
  } catch (error) {
    throw halfway(checkout, next) ?? error;
  }
  return true;
}
export function agent(root, action, id) {
  try {
    return execFileSync(process.execPath, ['tools/agents.mjs', action, id], {
      cwd: root,
      timeout: 30000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    // The dispatcher prints its own reason last. Git output above it stays private.
    const reason = error.stderr?.trim().split('\n').at(-1) || 'The dispatcher did not respond';
    const code = { null: 'STOPPED', 2: 'HALFWAY' }[error.status];
    throw Object.assign(Error(reason), { code });
  }
}
const leaseFile = (root, id) => join(directory(root), '..', 'swarm-leases', `${id}.json`);
export function assertLease(root, task, job) {
  if (closed(root, job)) throw closedWorktree(job);
  checkBase(root, job.base);
  const proof = reviewed(root, job.base, task.id);
  const stored = read(leaseFile(root, task.id));
  const lease = job.lease;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  if (
    !stored ||
    !lease ||
    proof.receipt !== job.proof.receipt ||
    lease.discovery !== proof.receipt ||
    lease.base !== job.base ||
    !same(lease.scope, task.scope) ||
    lease.branch !== taskBranch(task) ||
    Object.keys(stored).some((k) => !same(lease[k], stored[k]))
  )
    throw Error('Lease or discovery changed');
  return JSON.parse(agent(root, 'scope', task.id));
}
// Before a commit the branch stays at the base. After the write phase the files stay as reviewed.
export function intact(root, task, job) {
  if (assertLease(root, task, job).head !== (job.commit ?? job.base)) throw unexpected(task);
  if (
    job.phase !== 'write' &&
    digest(candidate(job.lease.path, job.base, task.scope)) !== digest(job.files)
  )
    throw edited(task.id);
}

// Read what the writer left in the worktree, in the repository format.
export function collect(root, task, job) {
  const { path } = job.lease;
  const files = () => steadily(job.lease, () => candidate(path, job.base, task.scope));
  onBranch(job.lease);
  const problems = whitespace(path, job.base);
  if (problems) throw Error(`Remove the whitespace errors:\n${problems.slice(0, 2000)}`);
  return files();
}

export function exactCandidate(root, task, job) {
  const { head, changes } = assertLease(root, task, job);
  const { path } = job.lease;
  if (!clean(path)) throw edited(task.id);
  const paths = Object.keys(job.files);
  const committed = Object.fromEntries(
    paths.map((name) => [name, git(path, 'show', `${head}:${name}`)]),
  );
  if (
    head !== job.commit ||
    changes.length !== paths.length ||
    changes.some((name) => !paths.includes(name)) ||
    git(path, 'rev-list', '--parents', '-1', head).trim() !== `${head} ${job.base}` ||
    gitPaths(path, 'ls-tree', '-z', head, '--', ...paths).some(
      (row) => !row.startsWith('100644 blob '),
    ) ||
    job.review?.decision !== 'approve' ||
    job.reviewed !== job.verified ||
    digest(committed) !== job.verified
  )
    throw Error('Reviewed, verified and committed revisions must match');
}
// --no-verify alone still runs prepare-commit-msg and post-commit on the host.
function commitWithoutHooks(path, message) {
  git(path, '-c', 'core.hooksPath=/dev/null', 'commit', '-m', message);
}
export function commit(root, task, job) {
  intact(root, task, job);
  const { path } = job.lease;
  unmixed(path);
  onBranch(job.lease);
  gitPaths(path, 'add', '--', ...Object.keys(job.files));
  git(path, 'diff', '--cached', '--check');
  commitWithoutHooks(path, `${task.automation.commit} (#${task.issue})`);
  const head = git(path, 'rev-parse', 'HEAD').trim();
  exactCandidate(root, task, { ...job, commit: head });
  return head;
}

// Running agents refresh by hand records the exact commit that a person accepted, with a new mark.
export function handedOver(root, { id, lease }) {
  const stored = lease && read(leaseFile(root, id));
  return !!stored && stored.accepted !== lease.accepted;
}
export function closed(root, { id, lease }) {
  return !!lease && !existsSync(leaseFile(root, id));
}
// The task's own commit reached develop. Later changes can touch the same files.
export function landed(root, { lease, commit }, base) {
  if (!commit) return false;
  try {
    const subject = git(root, 'log', '-1', '--format=%s', commit).trim();
    return subject.endsWith(`(#${lease.issue})`) && contains(root, commit, base);
  } catch {
    // Git no longer has the commit of an old, closed task.
    return false;
  }
}
// Git keeps a staged version apart from the file on disk. Staging again would replace it.
const changed = (path, ...args) =>
  gitPaths(path, 'diff', '--no-renames', '--name-only', '-z', ...args);
function unmixed(path) {
  const staged = changed(path, '--cached');
  const mixed = changed(path).filter((name) => staged.includes(name));
  if (mixed.length)
    throw Error(
      `Choose between the staged and unstaged versions of ${mixed.join(', ')} in the worktree, then resume.`,
    );
}
// Compare the files on disk with a commit through a separate index, so the worktree stays as it is.
function holds(path, commit) {
  const index = join(git(path, 'rev-parse', '--absolute-git-dir').trim(), 'swarm-compare');
  const lines = (...args) =>
    execFileSync('git', ['-C', path, ...args], {
      encoding: 'utf8',
      timeout: 30000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_INDEX_FILE: index },
    });
  try {
    lines('read-tree', commit);
    return !lines('diff', '--name-only') && !lines('ls-files', '--others', '--exclude-standard');
  } finally {
    rmSync(index, { force: true });
  }
}
const edited = (id, retrying) =>
  Error(
    `The worktree of ${id} differs from the accepted work. Undo only your own edits, or commit everything there${retrying ? '. Then retry.' : ` and run node swarm.mjs refresh ${id} to accept it. Then resume.`}`,
  );
// An edit that nobody accepted must not travel with recorded work or with an accepted commit. This
// check only reads. It returns the accepted commit if a replay that was cut short left it unpacked.
export function untouched(root, task, job, retrying = false) {
  const { path, base } = job.lease;
  onBranch(job.lease);
  const { base: onto, head: accepted } = read(leaseFile(root, job.id));
  const expected = record(job);
  const handed = handedOver(root, job);
  if (!expected && !handed) return;
  const tip = git(path, 'rev-parse', 'HEAD').trim();
  const tidy = clean(path);
  if (retrying && tidy) return;
  if (handed && tip === onto && accepted !== onto) {
    if (!changed(path, '--cached').length && holds(path, accepted)) return accepted;
  } else if (handed || expected.phase === 'ready' || tip !== base) {
    if (tidy) return;
  } else if (digest(candidate(path, base, task.scope)) === expected.files) return;
  throw edited(job.id, retrying);
}
// A retry accepts the commit on the branch, as agents refresh does.
export function accept(root, { id, lease }) {
  const file = leaseFile(root, id);
  const head = git(lease.path, 'rev-parse', 'HEAD').trim();
  save(file, { ...read(file), head, accepted: randomUUID() });
}
// Git leaves ignored files out of a new commit without a word.
function visible(id, path, base) {
  const added = changed(path, '--diff-filter=A', base, '--');
  const ignored = gitPaths(path, 'ls-files', '--cached', '--ignored', '--exclude-standard', '-z');
  const lost = added.filter((name) => ignored.includes(name));
  if (lost.length)
    throw Error(
      `Git ignores ${lost.join(', ')}, so it cannot be delivered. Remove it from the branch or change .gitignore in develop. Then run node swarm.mjs refresh ${id} and resume.`,
    );
}
const closedWorktree = ({ id, lease }) =>
  Error(
    `The worktree of ${id} was closed. Rename or delete ${lease.branch}, then run node swarm.mjs retry ${id}.`,
  );
const unexpected = (task) =>
  Error(
    `Unexpected commit on ${taskBranch(task)}. Inspect it, run node swarm.mjs refresh ${task.id} to keep it, then resume.`,
  );

// Prove that the worktree still holds this task's branch before a replay changes anything.
// A retry is the decision of a person, so it accepts the commits on the branch.
export function replayable(root, task, job, retrying = false) {
  const { id, lease, commit } = job;
  const { path, branch } = lease;
  if (closed(root, job)) throw closedWorktree(job);
  // A push can succeed when opening the pull request fails. That branch is never rewritten.
  if (git(root, 'branch', '-r', '--list', `origin/${branch}`).trim())
    throw Error(
      `${branch} is already on GitHub. Open its PR by hand, or delete the remote branch with git push and resume.`,
    );
  const { base, discovery, head: handed, accepted, ...fixed } = read(leaseFile(root, id));
  if (Object.keys(fixed).some((k) => JSON.stringify(fixed[k]) !== JSON.stringify(lease[k])))
    throw Error('Lease changed. Inspect the worktree before resuming.');
  // The dispatcher refuses another branch, foreign commits and paths outside the scope.
  const { head, base: from } = JSON.parse(agent(root, 'scope', task.id));
  const known = handedOver(root, job) ? [handed, base] : [commit ?? lease.base];
  if (!retrying && !known.includes(head)) throw unexpected(task);
  const unpacked = untouched(root, task, job, retrying);
  // The lease, branch and scope are known by now, so this moves only the branch of this task.
  if (unpacked) {
    onBranch(lease);
    git(path, 'reset', '--mixed', '--quiet', unpacked);
  }
  unmixed(path);
  visible(id, path, from);
  // Refuse what could never be committed while everything is still in its place.
  candidate(path, from, task.scope);
  return git(path, 'rev-parse', 'HEAD').trim();
}

// develop moved. Park the unpublished work in a local commit, let the dispatcher replay it on the
// new base, then return it to the worktree. A refusal or conflict leaves the branch as it was.
export function advance(root, task, job) {
  const { path, branch } = job.lease;
  const before = replayable(root, task, job);
  const tip = () => git(path, 'rev-parse', 'HEAD').trim();
  const changes = changedPaths(path, 'HEAD');
  let parked, index;
  if (changes.length) {
    onBranch(job.lease);
    index = git(path, 'write-tree').trim();
    git(path, 'add', '--all');
    commitWithoutHooks(path, `Park unfinished work (#${task.issue})`);
    parked = tip();
  }
  let lease;
  try {
    lease = JSON.parse(agent(root, 'refresh', task.id));
  } catch (error) {
    // The dispatcher checks its own update. Look here only if it was stopped before it could answer.
    // A person can have a rebase of their own open by now, and that is no reason to give it up.
    const next = `run node swarm.mjs refresh ${task.id} and resume`;
    const stopped =
      error.code === 'STOPPED' && halfway(job.lease, git(root, 'rev-parse', 'HEAD').trim(), next);
    if (stopped) throw stopped;
    if (error.code === 'HALFWAY') throw error;
    // Take back only the parked commit, never one that a person added since.
    const own = parked && tip() === parked && git(path, 'rev-parse', 'HEAD^').trim() === before;
    if (own && git(path, 'branch', '--show-current').trim() === branch) {
      unmixed(path);
      git(path, 'reset', '--soft', before);
      git(path, 'read-tree', index);
    }
    throw error;
  }
  // develop can bring new ignore rules. Check while Git still tracks every file of the task.
  visible(task.id, path, lease.base);
  const appeared = gitPaths(path, 'ls-files', '--others', '--exclude-standard', '-z');
  if (appeared.length)
    throw Error(
      `develop no longer ignores ${appeared.join(', ')}. Move it out of the worktree, or commit it and run node swarm.mjs refresh ${task.id}. Then resume.`,
    );
  // Leave nothing staged, so a staged version always belongs to a person.
  onBranch(lease);
  if (tip() !== lease.head || !clean(path))
    throw Error('Worktree changed during replay. Inspect the worktree and refresh the task.');
  git(path, 'reset', '--mixed', '--quiet', lease.base);
  delete job.commit;
  delete job.kept;
  delete job.verified;
  return lease;
}

// This is the only publishing path. No PR text or branch names come from a model.
export function publish(root, task, job) {
  const repo = repository();
  refresh(root, job.base);
  checkIssue(root, task, job.issueHash);
  exactCandidate(root, task, job);
  const branch = taskBranch(task);
  const ref = `refs/heads/${branch}`;
  function remote() {
    return git(root, 'ls-remote', '--heads', 'origin', ref).trim().split(/\s/)[0];
  }
  const prs = JSON.parse(
    gh(
      root,
      'pr',
      'list',
      '--repo',
      repo,
      '--head',
      branch,
      '--state',
      'all',
      '--json',
      'url,baseRefName,headRefOid,state',
    ),
  );
  if (prs.length) {
    if (
      prs.length !== 1 ||
      prs[0].state !== 'OPEN' ||
      prs[0].baseRefName !== 'develop' ||
      prs[0].headRefOid !== job.commit ||
      remote() !== job.commit
    )
      throw Error('A previous PR already exists. Inspect it before publishing.');
    return prs[0].url;
  }
  const before = remote();
  if (before && before !== job.commit) throw Error('Another push owns this branch');
  // A personal setting could otherwise push local tags as well.
  if (!before) git(root, 'push', '--no-follow-tags', 'origin', `${job.commit}:${ref}`);
  if (remote() !== job.commit) throw Error('Unexpected remote head');
  const lines = job.proof.proposal.observations
    .map((row) => `${job.proof.sources.find((s) => s.id === row.source).path} L${row.line}`)
    .join(', ');
  const body = [
    `Refs #${task.issue}`,
    `## ${task.id} · ${branch} → develop`,
    usageLine(directory(root), task),
    task.objective,
    `Discovery receipt ${job.proof.receipt}`,
    `Claude discovery and independent Codex review. Base ${job.base} (${lines}).`,
    `Automated tests: ${task.automation.tests.join(', ')}. ${task.evidence}`,
    ...retirements(task),
    `Reviewed candidate ${job.commit}. Changed paths: ${Object.keys(job.files).join(', ')}.`,
    `Code review passed. Isolated checks passed. The tests failed as required ${task.automation.control === 'base' ? 'without the change' : `with the ${task.automation.control} defect`}. Recheck the merge in CI.`,
    'Synthetic data only. No deployment or production acceptance. Revert via a tracked staging change if needed.',
  ].join('\n\n');
  return gh(
    root,
    'pr',
    'create',
    '--repo',
    repo,
    '--base',
    'develop',
    '--head',
    branch,
    '--title',
    `${task.automation.commit} (#${task.issue})`,
    '--body',
    body,
  ).trim();
}
