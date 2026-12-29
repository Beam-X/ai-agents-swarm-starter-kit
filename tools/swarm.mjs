import { execFileSync, spawnSync } from 'node:child_process';
import { setImmediate as turn } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { queue } from '../agents/plan.mjs';
import { subscription } from './swarm/clients.mjs';
import { checkBase, checkOrigin, publish, sync } from './swarm/delivery.mjs';
import { directory, eligible, evidence, git, heldBy, read, save } from './swarm/evidence.mjs';
import { handover } from './swarm/lock.mjs';
import { prepare, smokeJob, verify } from './swarm/sandbox.mjs';
import { control, jobFile, own, retry, run, status } from './swarm/supervisor.mjs';
import { taskRows, totals } from './swarm/usage.mjs';
import { usageReport } from './swarm/usage-report.mjs';

const print = (value) => console.log(JSON.stringify(value, null, 2));

// Follow develop. A restart loads the rules and queue of the new revision, never the old ones.
const live = (root, options) =>
  own(root, options.resume, async (abort) => {
    const restart = async (args) => {
      // Let a signal that arrived during the fetch end the run here.
      await turn();
      if (abort.signal.aborted) throw Error('Stopped before the restart');
      console.log('develop moved. Restarting on the new revision.');
      const { status } = spawnSync(process.execPath, ['tools/swarm.mjs', ...args], {
        cwd: root,
        stdio: 'inherit',
        env: { ...process.env, [handover]: '1' },
      });
      process.exitCode = status ?? 1;
    };
    if (sync(root)) return restart(process.argv.slice(2));
    try {
      await run(root, options, abort);
    } catch (error) {
      if (error.code !== 'MOVED' || !sync(root)) throw error;
      return restart(['resume', '--live', ...(options.publish ? ['--publish'] : [])]);
    }
  });

async function main() {
  const {
    values,
    positionals: [action = 'status', ...ids],
  } = parseArgs({
    options: {
      month: { type: 'string' },
      'claude-usd': { type: 'string' },
      'codex-usd': { type: 'string' },
      live: { type: 'boolean' },
      publish: { type: 'boolean' },
      jobs: { type: 'string' },
      'retry-minutes': { type: 'string' },
      branch: { type: 'string' },
      base: { type: 'string' },
    },
    allowPositionals: true,
  });
  const root = git('.', 'rev-parse', '--show-toplevel').trim();
  const base = git(root, 'rev-parse', 'HEAD').trim();
  const dir = directory(root);
  const id = ids[0];
  const task = queue.find((t) => t.id === id);
  const reporting = ['month', 'claude-usd', 'codex-usd'];
  if (action === 'usage') {
    if (
      ids.length > 1 ||
      (id && !/^[A-Z]+-\d+$/.test(id)) ||
      Object.keys(values).some((k) => !reporting.includes(k))
    )
      throw Error(
        'Use node swarm.mjs usage [TASK] [--month YYYY-MM] [--claude-usd AMOUNT] [--codex-usd AMOUNT]',
      );
    return print(usageReport(dir, id, values));
  }
  if (reporting.some((k) => Object.hasOwn(values, k)))
    throw Error('Budget options apply only to usage');
  if (['start', 'discover', 'resume'].includes(action)) {
    if (values.branch || values.base) throw Error('Branch and base options are for smoke only');
    if (!values.live)
      throw Error('Live CLI runs require --live. Use node swarm.mjs demo to rehearse offline.');
    const jobs = Number(values.jobs ?? 1),
      retryMinutes = Number(values['retry-minutes'] ?? 0);
    if (
      ![1, 2, 3].includes(jobs) ||
      !Number.isInteger(retryMinutes) ||
      retryMinutes < 0 ||
      retryMinutes > 1440
    )
      throw Error('Use 1–3 jobs and an optional cooldown of 1–1440 minutes');
    if (action === 'resume' && (ids.length || values.jobs || values['retry-minutes']))
      throw Error('Resume uses the saved batch');
    if (action === 'discover' && (!ids.length || values.publish))
      throw Error('Specify discovery IDs without --publish');
    return live(root, {
      ids,
      jobs,
      retryMinutes,
      resume: action === 'resume',
      discoveryOnly: action === 'discover',
      publish: !!values.publish,
    });
  }
  if (action === 'smoke') {
    if (ids.length || Object.keys(values).some((k) => !['branch', 'base'].includes(k)))
      throw Error('Use node swarm.mjs smoke [--branch issue/N-task --base REF]');
    const job = smokeJob(root, base, values.branch, values.base ?? 'origin/develop');
    const result = await verify(root, job, undefined, (name, code, log) => {
      console.log(name, code);
      if (code !== 0) console.log(log.slice(-4500));
    });
    if (!result.ok) throw Error(result.message);
    return;
  }
  if (Object.keys(values).length) throw Error('Unexpected options');
  if (['inspect', 'report', 'retry', 'publish'].includes(action)) {
    if (ids.length !== 1 || !task || task.role === 'human')
      throw Error('One non-human task ID required');
    if (action === 'inspect') return print(evidence(root, base, task));
    if (action === 'retry') return retry(root, id);
    const file = jobFile(dir, id);
    const saved = () => {
      const job = read(file);
      if (!job) throw Error('No saved job for this task');
      return job;
    };
    if (action === 'report') {
      const job = saved();
      return print({
        ...job,
        files: Object.keys(job.files ?? {}),
        taskUsage: totals(taskRows(dir, task)),
      });
    }
    // Publishing fetches develop and saves the job, so no batch may run meanwhile.
    return own(root, false, () => {
      const job = saved();
      if (job.phase !== 'ready')
        throw Error('Only a verified, committed candidate can be published');
      const url = publish(root, eligible(id), job);
      save(file, { ...job, phase: 'published', pr: url });
      console.log(url);
    });
  }
  if (ids.length) throw Error('Unexpected task ID');
  if (action === 'status') return print(status(root));
  if (action === 'pause' || action === 'stop') return control(root, action);
  if (action === 'doctor') {
    let failed = false;
    for (const name of ['claude', 'codex', 'git', 'gh', 'docker']) {
      try {
        if (name === 'claude' || name === 'codex') await subscription(name);
        else if (name === 'git') {
          checkOrigin(root);
          checkBase(root, base);
        } else
          execFileSync(
            name,
            name === 'gh' ? ['auth', 'status', '--hostname', 'github.com'] : ['info'],
            { stdio: 'ignore', timeout: 15000 },
          );
        console.log(name, 'ready');
      } catch {
        failed = true;
        console.log(name, 'check installation, sign-in or checkout');
      }
    }
    if (failed) process.exitCode = 1;
    return;
  }
  if (action === 'prepare') return prepare(root, base);
  throw Error(
    'Choose doctor, demo, inspect, prepare, smoke, discover, start, status, report, retry, usage, pause, resume, stop or publish',
  );
}
main().catch((error) => {
  console.error(
    heldBy(error) ??
      (error.status !== undefined
        ? 'External command failed. Inspect Git, CLI and Docker setup.'
        : error.message),
  );
  process.exitCode = 1;
});
