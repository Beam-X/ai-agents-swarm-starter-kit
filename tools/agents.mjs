// Local single-clone dispatcher. Live calls require an explicit flag.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { handoff } from '../agents/discovery.mjs';
import { brief, issueText, plan, queue, retirements, scopes, scopeViolations, state } from '../agents/plan.mjs';
import { checkSubjects, link, taskBranch } from '../agents/workflow.mjs';
import {
  clean,
  contains,
  directory,
  halfway,
  heldBy,
  keepIgnored,
  onBranch,
  reviewed,
  save,
} from './swarm/evidence.mjs';
import { usageLine } from './swarm/usage.mjs';

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 4_000_000 });
}
function records(dir) {
  return readdirSync(dir)
    .filter((p) => p.endsWith('.json'))
    .map((p) => JSON.parse(readFileSync(join(dir, p), 'utf8')));
}
function scoped(lease) {
  const list = (...args) =>
    git(lease.path, ...args)
      .split('\0')
      .filter(Boolean);
  onBranch(lease);
  git(lease.path, 'merge-base', '--is-ancestor', lease.base, 'HEAD');
  const own = ['log', '--no-merges', '-z'];
  checkSubjects(list(...own, '--format=%s', `${lease.base}..HEAD`), lease.issue);
  const changes = [
    ...new Set([
      ...list(...own, '--no-renames', '--format=', '--name-only', `${lease.base}..HEAD`, '--'),
      ...list('diff', '--no-renames', '--name-only', '-z', lease.base, 'HEAD', '--'),
      ...list('diff', '--no-renames', '--name-only', '-z', lease.base, '--'),
      ...list('diff', '--no-renames', '--cached', '--name-only', '-z', lease.base, '--'),
      ...list('ls-files', '--others', '--exclude-standard', '-z'),
    ]),
  ];
  const outside = scopeViolations(changes, lease.scope);
  if (outside.length) throw Error(`Out of scope: ${JSON.stringify(outside)}`);
  return { base: lease.base, head: git(lease.path, 'rev-parse', 'HEAD').trim(), changes };
}

// Assignments and refreshes start from the reviewed develop that this checkout already fetched.
function syncedBase(root) {
  const base = git(root, 'rev-parse', 'HEAD').trim();
  if (git(root, 'branch', '--show-current').trim() !== 'develop')
    throw Error('Start from develop. Fetch origin and fast-forward develop first.');
  if (git(root, 'rev-parse', '--verify', 'refs/remotes/origin/develop').trim() !== base)
    throw Error('Sync develop with origin/develop before assigning a task');
  if (!clean(root)) throw Error('Start from a clean, committed revision');
  return base;
}
function published(root, branch) {
  return git(root, 'branch', '-r', '--list', '--format=%(objectname)', `origin/${branch}`).trim();
}
// A person can put the branch on a newer develop to resolve a conflict, and develop can move again
// meanwhile. Only the commits that develop does not have belong to the task.
function fork(lease) {
  const from = git(lease.path, 'merge-base', 'refs/remotes/origin/develop', 'HEAD').trim();
  if (!contains(lease.path, lease.base, from))
    throw Error(`${lease.branch} no longer contains its assigned base. Restore it first.`);
  return from;
}
// Published history is never rewritten, and a rebase drops what a person changed inside a merge
// commit. Such a branch gets a merge commit instead.
function replay(root, { id, path, branch, issue, base: old }, base) {
  git(root, 'merge-base', '--is-ancestor', old, base);
  if (contains(path, base)) return;
  const merges = git(path, 'rev-list', '--merges', `${old}..HEAD`).length > 0;
  const command =
    published(root, branch) || merges
      ? ['merge', '--ff', '-m', `Merge develop into ${branch} (#${issue})`, base]
      : ['rebase', '--onto', base, old];
  keepIgnored(path, base, command[0] === 'rebase' ? old : undefined);
  // Set for these commands only, because the configuration belongs to every worktree of the clone.
  // When develop renames a folder, Git would also move the new files of the task into it. A rebase
  // could move other branches that contain the same commits. Git before 2.38 ignores that setting.
  const folders = '-c merge.directoryRenames=false';
  const branches = '-c rebase.updateRefs=false';
  onBranch({ path, branch });
  try {
    git(path, ...`${folders} ${branches}`.split(' '), ...command);
  } catch (error) {
    const conflict = git(path, 'ls-files', '--unmerged').length > 0;
    try {
      git(path, command[0], '--abort');
    } catch {
      // Nothing was open, or the same problem stops this command too.
    }
    const stopped = halfway({ path, branch }, base, `run node swarm.mjs refresh ${id}`);
    if (stopped) throw stopped;
    if (!conflict)
      throw Error(
        heldBy(error) ??
          `Git could not update ${branch}, but there is no conflict. Run node swarm.mjs refresh ${id} to see its message, and fix the cause.`,
      );
    const manual =
      command[0] === 'merge'
        ? `git ${folders} merge --ff ${base} and resolve the files`
        : `git ${folders} ${branches} ${command.join(' ')} and resolve the files. After each step run git ${folders} rebase --continue, or --skip to drop that commit`;
    throw Error(
      `develop conflicts with this branch. In its worktree commit your work, run ${manual}. Then run node swarm.mjs refresh again.`,
    );
  }
}
function writeBrief(path, packet, proof) {
  mkdirSync(join(path, '.agent-state'), { recursive: true });
  const file = join(path, '.agent-state', 'brief.md');
  writeFileSync(file, [packet, handoff(proof)].join('\n\n'));
  return file;
}

async function main([action = 'list', id, ...extra]) {
  if (extra.length) throw Error('Unexpected arguments');
  const root = git('.', 'rev-parse', '--show-toplevel').trim();
  const dir = join(
    git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim(),
    'swarm-leases',
  );
  mkdirSync(dir, { recursive: true });

  const lock = join(dir, 'lock');
  try {
    mkdirSync(lock);
  } catch {
    throw Error('Dispatcher busy. Retry or inspect the stale lock.');
  }
  try {
    const leases = records(dir);
    const tasks = plan(queue, state, leases);
    if (action === 'list') {
      if (!tasks.length)
        console.log('The queue is empty. Run node swarm.mjs demo or see docs/getting-started.md.');
      for (const t of tasks)
        console.log(
          t.id.padEnd(12),
          `#${t.issue}`.padEnd(7),
          t.status.padEnd(10),
          (t.writer ?? 'human').padEnd(20),
          t.reason,
        );
      for (const lease of leases) console.log('Active', lease.id, lease.path, lease.started);
      return;
    }
    const task = tasks.find((t) => t.id === id);
    if (!task) throw Error('Unknown task. Use node swarm.mjs list.');
    const record = join(dir, `${id}.json`);
    if (action === 'issue') return console.log(issueText(task));
    if (['scope', 'close', 'pr', 'refresh'].includes(action)) {
      const lease = leases.find((l) => l.id === id);
      if (!lease) throw Error('Task is not active');
      // Closing only removes a clean worktree, so it still works after the assignment changed.
      if (
        action !== 'close' &&
        (lease.issue !== task.issue ||
          lease.branch !== taskBranch(task) ||
          JSON.stringify(lease.scope) !== JSON.stringify(task.scope))
      )
        throw Error('Assignment changed. Inspect the worktree and original brief.');
      const base = action === 'refresh' ? syncedBase(root) : lease.base;
      const own = { ...lease, base: fork(lease) };
      const result = scoped(own);
      const tip = published(root, lease.branch);
      if (['refresh', 'pr'].includes(action) && tip && !contains(lease.path, tip))
        throw Error(
          `This worktree lacks commits that are published on ${lease.branch}. Restore them, because published history is never rewritten.`,
        );
      if (action === 'refresh') {
        if (!clean(lease.path)) throw Error('Commit or preserve outstanding work first');
        const proof = reviewed(root, base, id);
        if (base !== lease.base) replay(root, own, base);
        const head = git(lease.path, 'rev-parse', 'HEAD').trim();
        // The mark is new each time, so accepting the same commit again also counts as a decision.
        const moved = { ...lease, base, discovery: proof.receipt, head, accepted: randomUUID() };
        save(record, moved);
        const file = writeBrief(lease.path, brief({ ...task, status: 'ready' }, base), proof);
        return console.log(JSON.stringify({ ...moved, writer: task.writer, brief: file }, null, 2));
      }
      const proof = ['pr'].includes(action) ? reviewed(root, lease.base, id) : null;
      if (
        proof &&
        (proof.receipt !== lease.discovery || git(root, 'rev-parse', 'HEAD').trim() !== lease.base)
      )
        throw Error('Stale assignment. Repeat discovery from the correct base.');
      if (action === 'pr') {
        if (
          !clean(lease.path) ||
          !git(lease.path, 'diff', '--name-only', lease.base, 'HEAD', '--').trim()
        )
          throw Error('Commit the task changes and leave the worktree clean before preparing a PR');
        return console.log(
          [
            `Refs #${task.issue}`,
            `## ${id} · ${lease.branch} → develop`,
            task.objective,
            usageLine(directory(root), task),
            `Discovery receipt ${proof.receipt}`,
            `Base \`${lease.base}\` · candidate \`${result.head}\` · scope \`${scopes(task.scope).join(', ')}\``,
            `Acceptance target: ${task.evidence}`,
            ...retirements(task),
            '## Evidence',
            '- Automated test paths, cases and before/after results for each change',
            '- Changes and behavior observed\n- Checks run and skipped, results and evidence links\n- Remaining risks and recovery steps\n- Independent review and required decisions',
          ].join('\n\n'),
        );
      }
      console.log(JSON.stringify(result, null, 2));
      if (action === 'close') {
        if (!clean(lease.path)) throw Error('Commit or preserve outstanding work first');
        git(root, 'worktree', 'remove', lease.path);
        unlinkSync(record);
        console.log('Worktree removed. Branch retained for review:', lease.branch);
      }
      return;
    }
    const base = git(root, 'rev-parse', 'HEAD').trim();
    const packet = brief(task, base);
    if (action === 'brief')
      return console.log(
        'PREVIEW ONLY. Discovery review required before implementation.\n',
        packet,
      );
    if (action !== 'start')
      throw Error('Expected list, issue, brief, start, refresh, scope, pr or close');
    if (leases.length >= 3) throw Error('Three active assignments already');
    syncedBase(root);
    const proof = reviewed(root, base, id);
    const branch = taskBranch(task);
    const path = resolve(dirname(root), `${basename(root)}-${branch.slice('issue/'.length)}`);
    if (existsSync(path)) throw Error('Worktree path already exists');
    const lease = {
      id,
      discovery: proof.receipt,
      issue: task.issue,
      url: link(task.issue),
      path,
      branch,
      scope: task.scope,
      base,
      started: new Date().toISOString(),
    };
    const existing = git(root, 'branch', '--list', '--format=%(objectname)', branch).trim();
    if (published(root, branch) || (existing && existing !== base))
      throw Error(
        'Task branch already has history. Resume it with its owner instead of starting another.',
      );
    if (existing) git(root, 'worktree', 'add', path, branch);
    else git(root, 'worktree', 'add', '-b', branch, path, base);
    writeFileSync(record, JSON.stringify(lease), { flag: 'wx' });
    const packetPath = writeBrief(path, packet, proof);
    console.log(JSON.stringify({ ...lease, writer: task.writer, brief: packetPath }, null, 2));
  } finally {
    rmdirSync(lock);
  }
}
main(process.argv.slice(2)).catch((err) => {
  console.error(heldBy(err) ?? err.message);
  // The supervisor must not touch a worktree that Git left halfway.
  process.exitCode = err.code === 'HALFWAY' ? 2 : 1;
});
