import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exampleCheckout } from '../tools/demo.mjs';
import { git } from '../tools/swarm/evidence.mjs';

export function scratch(t) {
  const parent = mkdtempSync(join(tmpdir(), 'swarm-project-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  return exampleCheckout(parent);
}
export const invoke = (cwd, ...args) => {
  const env = {
    PATH: process.env.PATH,
    HOME: cwd,
    TMPDIR: tmpdir(),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  return spawnSync(process.execPath, args, { cwd, encoding: 'utf8', env, timeout: 60000 });
};
export const cli = (root, ...args) => invoke(root, 'swarm.mjs', ...args);
export const ok = (r) => assert.equal(r.status, 0, r.stderr + ' ' + r.stdout);
export function ready(t) {
  const root = scratch(t);
  ok(cli(root, 'init', 'example/words', '--example', '1'));
  git(root, 'init', '-b', 'develop');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'user.email', 'demo@example.invalid');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'Initial example');
  git(root, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
  return root;
}
