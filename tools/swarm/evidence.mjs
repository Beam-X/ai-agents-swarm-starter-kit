import { project } from '../../agents/config.mjs';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { packetLimit, validateApproval } from '../../agents/discovery.mjs';
import { plan, queue, state } from '../../agents/plan.mjs';
import { gitPaths } from './candidate.mjs';

export const automated = (id) => queue.find((t) => t.id === id)?.automation;
export function git(root, ...args) {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 4_000_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
// Name the option, because a personal Git setting can hide untracked files.
export function clean(path) {
  return !git(path, 'status', '--porcelain', '--untracked-files=normal').length;
}
const operations = {
  CHERRY_PICK_HEAD: 'cherry-pick',
  REVERT_HEAD: 'revert',
  'rebase-merge': 'rebase',
  'rebase-apply': 'rebase',
  MERGE_HEAD: 'merge',
};
// A linked worktree has its own index and HEAD, and shares the branches with the other worktrees.
function gitState(path, branch) {
  const held = ['index', 'HEAD', 'ORIG_HEAD', 'AUTO_MERGE', `refs/heads/${branch}`];
  const names = [
    'HEAD',
    'index',
    ...Object.keys(operations),
    ...held.map((name) => `${name}.lock`),
  ];
  const options = names.flatMap((name) => ['--git-path', name]);
  const files = git(path, 'rev-parse', '--path-format=absolute', ...options)
    .trimEnd()
    .split('\n');
  const present = (name) => existsSync(files[names.indexOf(name)]);
  return {
    head: files[0],
    index: files[1],
    lock: () => files.find((file) => file.endsWith('.lock') && existsSync(file)),
    operation: () => operations[Object.keys(operations).find(present)],
  };
}
const pause = new Int32Array(new SharedArrayBuffer(4));
const busy = (lock) =>
  `Git holds ${lock}. Wait a moment and try again. If no Git command is running, a person has to delete that file first.`;
// A person can switch the worktree at any time. Git replaces the files first and moves the branch
// last, and locks the index, HEAD or the branch meanwhile. A crashed command leaves its lock behind,
// and the next one can then stop halfway. So nothing reads, writes or moves without this check. The
// result changes as soon as another command does something here.
export function onBranch({ path, branch }) {
  const { head, index, lock, operation } = gitState(path, branch);
  const mark = () => {
    if (lock()) return;
    const { ino, mtimeNs } = lstatSync(index, { bigint: true, throwIfNoEntry: false }) ?? {};
    return [readFileSync(head, 'utf8'), ino, mtimeNs].join(' ');
  };
  // Give a short command, such as the status check of an editor, the time to end.
  for (const deadline = Date.now() + 1000; ; Atomics.wait(pause, 0, 0, 50)) {
    const before = mark();
    const current = git(path, 'branch', '--show-current').trim();
    if (before && mark() === before) {
      // The task would read half of it, and a failed update would abort it.
      if (operation())
        throw Error(
          `A ${operation()} is open in ${path}. Finish or abort it there, then try again.`,
        );
      if (current === branch) return before;
      throw Error(`Branch changed. Switch the worktree back to ${branch}, then try again.`);
    }
    if (Date.now() < deadline) continue;
    throw Error(lock() ? busy(lock()) : 'Git keeps changing the worktree. Try again.');
  }
}
// Whatever was read while Git changed the files can belong to another branch, so read it again.
export function steadily(lease, read) {
  for (let i = 0; i < 5; i++) {
    const before = onBranch(lease);
    let result, problem;
    try {
      result = read();
    } catch (error) {
      problem = error;
    }
    if (onBranch(lease) !== before) continue;
    if (problem) throw problem;
    return result;
  }
  throw Error('Git keeps changing the worktree. Try again.');
}
// An update can fail after Git changed the worktree, and then its abort can fail too. The worktree was
// clean before it, so any change now counts, even a file of the task that Git only removed. The
// commands put everything into a stash, because a person can also have saved an edit meanwhile.
export function halfway({ path, branch }, commit, next = 'try again') {
  const current = git(path, 'branch', '--show-current').trim();
  if (current && current !== branch) return;
  const { lock, operation } = gitState(path, branch);
  if (current && !operation() && clean(path)) return;
  // The new commit can stop ignoring a private file. Git did not write it, so it must not be stashed.
  const written = new Set(
    gitPaths(
      path,
      'diff',
      '--no-renames',
      '--name-only',
      '-z',
      `refs/heads/${branch}`,
      commit,
      '--',
    ),
  );
  const own = gitPaths(path, 'ls-files', '--others', '--exclude-standard', '-z').filter(
    (name) => !written.has(name),
  );
  const more = own.length > 5 ? ` and ${own.length - 5} more untracked files` : '';
  const steps = [
    lock() ? `If no Git command is running, delete ${lock()}.` : 'Fix what stopped Git.',
    ...(own.length
      ? [`Move your ${own.slice(0, 5).join(', ')}${more} out of that directory.`]
      : []),
  ];
  const commands = ['git add --all', 'git stash', `git switch --no-overwrite-ignore ${branch}`];
  if (operation()) commands.unshift(`git ${operation()} --quit`);
  return Object.assign(
    Error(
      `Git stopped halfway in ${path}. The commits are safe on ${branch}. ${steps.join(' ')} Then run there ${commands.join(', ')}. Move any conflicting ignored files before retrying the switch. Check your stash before resuming. Then ${next}.`,
    ),
    { code: 'HALFWAY' },
  );
}
// Git overwrites ignored files without a word when another commit has a file in their place. Refuse
// before a move to that commit. A rebase also writes every file of the commits since `from`.
export function keepIgnored(path, commit, from = 'HEAD') {
  const list = (...args) => gitPaths(path, ...args);
  const names = ['--no-renames', '--name-only', '-z'];
  const incoming = new Set([
    ...list('diff', ...names, '--diff-filter=d', 'HEAD', commit, '--'),
    ...list('log', ...names, '--format=', `${from}..HEAD`, '--'),
  ]);
  const tracked = list('ls-files', '-z');
  const known = new Set(tracked);
  const folded = new Map(tracked.map((name) => [name.toLowerCase(), name]));
  const onDisk = (name) => lstatSync(join(path, name), { throwIfNoEntry: false });
  // On macOS a tracked file also answers to its name in another case.
  const ours = (name, stat) => {
    const other = folded.get(name.toLowerCase());
    return known.has(name) || (!!other && onDisk(other)?.ino === stat.ino);
  };
  const local = [];
  for (const name of incoming) {
    const parts = name.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const item = parts.slice(0, i).join('/');
      const stat = onDisk(item);
      if (!stat) break;
      if (!stat.isDirectory()) {
        if (!ours(item, stat)) local.push(item);
        break;
      }
      if (i < parts.length) continue;
      // Read the folder itself, because Git would only find it under its exact name.
      for (const entry of readdirSync(join(path, item), { recursive: true, withFileTypes: true })) {
        const inner = join(relative(path, entry.parentPath), entry.name);
        if (!entry.isDirectory() && !ours(inner, onDisk(inner))) local.push(inner);
      }
    }
  }
  const found = [...new Set(local)];
  if (found.length) {
    const more = found.length > 5 ? ` and ${found.length - 5} more` : '';
    throw Error(
      `The update would overwrite ignored local files. Move ${found.slice(0, 5).join(', ')}${more} out of the worktree, then try again.`,
    );
  }
}
// Git only says that a lock file is in its way.
export function heldBy(error) {
  const lock = /'([^'\n]+\.lock)'/.exec(error.stderr)?.[1];
  return lock && busy(lock);
}
export function contains(path, commit, tip = 'HEAD') {
  try {
    git(path, 'merge-base', '--is-ancestor', commit, tip);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}
export function directory(root) {
  return join(
    git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim(),
    'agent-swarm',
  );
}
export function read(file) {
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
}
export function save(file, value) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}
export function eligible(id) {
  const task = plan().find((t) => t.id === id);
  if (task?.status !== 'ready')
    throw Error(`${id} is not ready: ${task?.reason || task?.status || 'unknown'}`);
  return queue.find((t) => t.id === id);
}

// The blob ID changes only with the file, so an unrelated merge keeps the approval valid.
// A commit never changes, so one process reads each file once.
const cache = new Map();
function committed(root, base, path) {
  const key = `${base}:${path}`;
  if (!cache.has(key)) {
    const blob = git(root, 'rev-parse', key).trim();
    cache.set(key, { blob, text: git(root, 'cat-file', 'blob', blob) });
  }
  return cache.get(key);
}

export function evidence(root, base, task) {
  const sources = [];
  function append(repo, revision, path, first, contents, required = true) {
    if (!contents.trim() || contents.includes('\0')) throw Error('Missing source text');
    sources.push({
      id: sources.length + 1,
      repo,
      revision,
      path,
      required,
      lines: contents.split('\n').map((line, i) => [first + i, line]),
    });
  }
  function local(path, required = true) {
    if (
      !/^[\w./-]+$/.test(path) ||
      path.includes('..') ||
      path.split('/').some((s) => s.startsWith('.'))
    )
      throw Error('Invalid evidence path');
    const { blob, text } = committed(root, base, path);
    append(project.repository ?? 'local', blob, path, 1, text, required);
  }
  const { required = task.sources ?? [], context = [] } = task.automation ?? {};
  for (const path of required) local(path);
  for (const path of context) local(path, false);
  if (!sources.length || sources.length > 40)
    throw Error('Provide between one and forty evidence sources.');
  const note = 'Trace the behavior at this revision. Flag any missing requirements.';
  const packet = {
    version: 1,
    base,
    task,
    note,
    guidance: ['AGENTS.md', ...task.playbooks.map((p) => `agents/playbooks/${p}.md`)].map(
      (path) => [path, committed(root, base, path).blob],
    ),
    dependencies: task.dependencies.map((id) => [id, state.accepted[id]]),
    sources,
  };
  const size = JSON.stringify(packet).length;
  const limit = packetLimit(task);
  if (size > limit) {
    const largest = sources
      .map((source) => [source.path, JSON.stringify(source).length])
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([path, length]) => `${path} (${length})`);
    throw Error(
      `Narrow the evidence before discovery. Packet uses ${size} of ${limit} characters. Largest sources: ${largest.join(', ')}.`,
    );
  }
  return packet;
}

export function proofFile(root, id) {
  return join(directory(root), 'approvals', `${id}.json`);
}
export function reviewed(root, base, id) {
  const task = eligible(id);
  const record = read(proofFile(root, id));
  if (!record) throw Error(`Run node swarm.mjs discover ${id} --live before starting work`);
  try {
    return validateApproval(evidence(root, base, task), record);
  } catch (error) {
    throw Error(`${error.message} Use node swarm.mjs discover ${id} --live, then repeat this step.`);
  }
}
