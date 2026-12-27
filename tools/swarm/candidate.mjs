import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { scopeViolations } from '../../agents/plan.mjs';

const maxFiles = 30;
const maxSize = 400_000;

// Paths can contain Next.js route brackets, so Git must never read them as patterns.
export function gitPaths(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, '--literal-pathspecs', ...args], {
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 8_000_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
    .split('\0')
    .filter(Boolean);
}

export function changedPaths(worktree, base) {
  return [
    ...new Set([
      ...gitPaths(worktree, 'diff', '--no-renames', '--name-only', '-z', base, '--'),
      ...gitPaths(worktree, 'ls-files', '--others', '--exclude-standard', '-z'),
    ]),
  ].sort();
}

// These files can switch off a check, hide a change from review or run code during a build.
export function maintained(path) {
  return (
    /(^|\/)\./.test(path) ||
    /(^|\/)(package\.json|biome\.jsonc?|tsconfig[\w.-]*\.json|[\w.-]+\.config\.[cm]?[jt]s)$/.test(
      path,
    )
  );
}

// The candidate is the exact text of every changed file. Reviews, checks and commits use its digest.
export function candidate(worktree, base, scope) {
  const paths = changedPaths(worktree, base);
  const outside = scopeViolations(paths, scope);
  if (outside.length) throw Error(`Out of scope: ${JSON.stringify(outside)}`);
  const settings = paths.filter(maintained);
  if (settings.length) throw Error(`Only a maintainer changes ${settings.join(', ')}`);
  if (paths.length > maxFiles) throw Error(`Change at most ${maxFiles} files in one task`);
  const files = {};
  let size = 0;
  for (const path of paths) {
    const stat = lstatSync(join(worktree, path), { throwIfNoEntry: false });
    if (!stat?.isFile())
      throw Error(`Keep ${path} as a regular file. Deletions need a maintainer.`);
    if (stat.mode & 0o111) throw Error(`${path} is executable. Run chmod 644 on it first.`);
    files[path] = readFileSync(join(worktree, path), 'utf8');
    size += files[path].length;
    if (files[path].includes('\0') || size > maxSize)
      throw Error('Candidate is binary or larger than the review limit');
  }
  return files;
}

// A new file only appears in a diff once Git knows its path, so record the intent to add it.
function includeNew(worktree) {
  const fresh = gitPaths(worktree, 'ls-files', '--others', '--exclude-standard', '-z');
  if (fresh.length) gitPaths(worktree, 'add', '--intent-to-add', '--', ...fresh);
}
// Git reports trailing spaces and conflict markers with exit code 2.
export function whitespace(worktree, base) {
  includeNew(worktree);
  const { status, stdout } = spawnSync('git', ['-C', worktree, 'diff', '--check', base, '--'], {
    encoding: 'utf8',
    timeout: 30000,
  });
  return status === 0 ? '' : stdout || 'Git could not check the change';
}
export function candidateDiff(worktree, base) {
  includeNew(worktree);
  const flags = ['--text', '--no-textconv', '--no-ext-diff', '--no-color'];
  const diff = gitPaths(worktree, 'diff', ...flags, base, '--').join('\0');
  return diff.length > 120_000
    ? `${diff.slice(0, 120_000)}\nDiff shortened. Read the remaining changed files with the tools: ${changedPaths(worktree, base).join(', ')}`
    : diff;
}
