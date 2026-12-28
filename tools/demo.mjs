// Feed a known, synthetic project to the same coordinator used for live jobs.
// Run in a child so it loads the example queue, even after the kit is customized.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const kit = fileURLToPath(new URL('../', import.meta.url));
export function exampleCheckout(parent) {
  const root = join(parent, 'example');
  mkdirSync(root);
  for (const name of [
    'tools',
    'swarm.mjs',
    'AGENTS.md',
    '.gitignore',
    'examples/word-count',
    'agents/config.mjs',
    'agents/discovery.mjs',
    'agents/plan.mjs',
    'agents/workflow.mjs',
    'agents/playbooks/verification.md',
  ]) {
    cpSync(join(kit, name), join(root, name), { recursive: true });
  }
  // The sample has no project lockfile, private packages or extra build steps.
  cpSync(join(root, 'examples/word-count/Dockerfile'), join(root, 'tools/swarm/Dockerfile'));
  writeFileSync(join(root, 'package.json'), '{"private":true,"type":"module"}\n');
  for (const [file, data] of Object.entries({
    queue: [],
    state: { accepted: {}, blocked: {} },
    mutations: {},
    project: {
      repository: null,
      models: { claude: 'default', codex: 'default' },
      prices: {},
      writableRoots: ['src', 'tests'],
    },
  }))
    writeFileSync(join(root, 'agents', file + '.json'), JSON.stringify(data) + '\n');
  return root;
}

export function demo({ docker = false } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'swarm-rehearsal-'));
  try {
    const cwd = exampleCheckout(folder);
    const env = {
      PATH: process.env.PATH,
      HOME: folder,
      TMPDIR: tmpdir(),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    };
    const run = (cmd, ...args) =>
      execFileSync(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'inherit'], timeout: 60000 });
    console.log('Offline demo • scripted agents, real Git worktree and real tests');
    run(process.execPath, 'swarm.mjs', 'init', 'example/words', '--example', '1');
    run('git', 'init', '--quiet', '-b', 'develop');
    run('git', 'config', 'user.name', 'Demo');
    run('git', 'config', 'user.email', 'demo@example.invalid');
    run('git', 'add', '.');
    run('git', 'commit', '--quiet', '-m', 'Initial example');
    run('git', 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
    if (docker) {
      for (const key of ['DOCKER_HOST', 'DOCKER_CONTEXT'])
        if (process.env[key]) env[key] = process.env[key];
      env.DOCKER_CONFIG = process.env.DOCKER_CONFIG || join(homedir(), '.docker');
    }
    execFileSync(process.execPath, ['tools/rehearsal.mjs', ...(docker ? ['--docker'] : [])], {
      cwd,
      env,
      stdio: 'inherit',
      timeout: docker ? 1_200_000 : 90_000,
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  console.log(
    'Done. The temporary repository was removed. No model calls, pushes or pull requests.',
  );
}

if (import.meta.main) {
  if (process.argv.length !== 3 || process.argv[2] !== '--docker')
    throw Error('Use node tools/demo.mjs --docker for the Docker rehearsal');
  demo({ docker: true });
}
