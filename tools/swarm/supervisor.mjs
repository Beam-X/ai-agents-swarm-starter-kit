import { appendFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { digest, identity, validateApproval } from '../../agents/discovery.mjs';
import { plan, queue, scopes, state } from '../../agents/plan.mjs';
import { context } from './context.mjs';
import { candidate, candidateDiff, gitPaths } from './candidate.mjs';
import { failure, subscription } from './clients.mjs';
import {
  accept,
  advance,
  agent,
  checkBase,
  checkIssue,
  closed,
  collect,
  commit,
  handedOver,
  intact,
  landed,
  publish,
  refresh,
  replayable,
  untouched,
} from './delivery.mjs';
import { createJob, record, route, step } from './engine.mjs';
import {
  automated,
  clean,
  contains,
  directory,
  eligible,
  evidence,
  git,
  heldBy,
  onBranch,
  proofFile,
  read,
  save,
  steadily,
} from './evidence.mjs';
import { holder, inherits, acquire as lock, release, running } from './lock.mjs';
import { ensureImage, verify } from './sandbox.mjs';

export const jobFile = (dir, id) => join(dir, 'jobs', `${id}.json`);
const commandFile = (dir) => join(dir, 'command.json');
const runFile = (dir) => join(dir, 'batch.json');
const ongoing = (batch) => ['running', 'cooldown'].includes(batch?.state);

function acquire(dir, resume) {
  // A process that was killed during its first fetch had no batch yet, so there is none to resume.
  const handed = lock(dir, () => !resume && ongoing(read(runFile(dir))));
  // A restart keeps a pause or stop that was requested before it.
  if (!handed) save(commandFile(dir), { command: 'run' });
}
// One process owns the clone from the first fetch until its last task ends. Nothing else may move
// the checkout meanwhile.
export async function own(root, resume, work) {
  const dir = directory(root);
  if (resume && running(dir) && !inherits(dir) && ongoing(read(runFile(dir))))
    return control(root, 'run');
  acquire(dir, resume);
  // An interrupted fetch or restart releases the clone too.
  const abort = new AbortController();
  const stop = () => abort.abort();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, stop);
  try {
    return await work(abort);
  } finally {
    for (const signal of signals) process.off(signal, stop);
    release(dir);
  }
}
function event(dir, id, phase, fields = {}) {
  appendFileSync(
    join(dir, 'history.jsonl'),
    `${JSON.stringify({ time: new Date().toISOString(), id, phase, ...fields })}\n`,
    { mode: 0o600 },
  );
  console.log(`${id}  ${phase}`, fields.client ?? '');
}
function command(dir) {
  return read(commandFile(dir))?.command;
}
export function control(root, action) {
  const dir = directory(root);
  if (!running(dir)) throw Error('No running supervisor');
  if (command(dir) === 'stop') throw Error('Already stopping');
  save(commandFile(dir), { command: action });
  console.log(`Requested ${action} from ${holder(dir)}`);
}
export function status(root) {
  const dir = directory(root),
    batch = read(runFile(dir));
  const live = running(dir);
  return {
    active: live,
    command: live ? command(dir) : undefined,
    lastBatch: batch,
    tasks: plan().map((t) => {
      const job = read(jobFile(dir, t.id));
      return {
        id: t.id,
        issue: t.issue,
        phase: job?.phase ?? t.status,
        base: job?.base,
        discoveryAttempts: job?.discoveryAttempts,
        codeAttempts: job?.codeAttempts,
        commit: job?.commit,
        pr: job?.pr,
        problem: job?.problem || job?.lastError || t.reason || undefined,
      };
    }),
  };
}

// Only a person clears a block. The task starts again from discovery and keeps an open worktree.
export function retry(root, id) {
  const dir = directory(root);
  acquire(dir, false);
  try {
    renew(root, dir, id);
  } finally {
    release(dir);
  }
}
const reviewFixes = (job) =>
  `${job.id} is published. Continue review fixes on ${job.pr} using the same branch. See docs/operations.md under Changes requested after publication.`;

function renew(root, dir, id) {
  const job = read(jobFile(dir, id));
  if (job?.phase === 'published') throw Error(reviewFixes(job));
  const gone = !!job && closed(root, job);
  if (!job || (job.phase !== 'blocked' && !gone))
    throw Error('Only a blocked or closed task needs a retry');
  const base = git(root, 'rev-parse', 'HEAD').trim();
  const task = eligible(id);
  const next = createJob(evidence(root, base, task));
  if (gone) {
    const { branch } = job.lease;
    if (git(root, 'branch', '--all', '--list', branch, `origin/${branch}`).trim())
      throw Error(
        `${branch} still exists here or as origin/${branch}. Rename or delete it, run git fetch --prune origin, then retry.`,
      );
  } else if (job.lease) {
    next.lease = job.lease;
    next.commit = replayable(root, task, job, true);
    // Later edits need a decision of their own. Unfinished work without a record stays open.
    next.kept = record(job);
    if (clean(job.lease.path)) {
      accept(root, job);
      next.kept = { phase: 'ready' };
    }
    console.log(`${id} continues from ${next.commit.slice(0, 12)} on ${job.lease.branch}`);
  }
  save(join(dir, 'archive', `${id}-${Date.now()}.json`), job);
  save(jobFile(dir, id), next);
  event(dir, id, 'retry', { base });
}

// `busy` lists tasks in other worker slots. They hold no lease until their discovery is approved.
function available(dir, id, { discoveryOnly = false, busy = [], ignore = [] } = {}) {
  const leasesDir = join(dir, '..', 'swarm-leases');
  const leases = existsSync(leasesDir)
    ? readdirSync(leasesDir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => read(join(leasesDir, f)))
    : [];
  const own = read(jobFile(dir, id))?.lease;
  const others = [...leases, ...busy.filter((t) => !leases.some((l) => l.id === t.id))].filter(
    (l) =>
      !ignore.includes(l.id) &&
      // Repeating discovery is safe while a person holds the task. Starting a second writer is not.
      (l.id !== id || !(discoveryOnly || (l.started === own?.started && l.path === own?.path))),
  );
  return (
    others.length < 3 && plan(queue, state, others).find((t) => t.id === id)?.status === 'ready'
  );
}

// Published, or committed and then closed by the person who merged it.
function finished(root, job) {
  if (!job || job.phase === 'published') return !!job;
  return closed(root, job) && (job.phase === 'ready' || landed(root, job, 'HEAD'));
}
// A blocked task returns to the default batch only when its evidence is different now.
function reopened(root, base, job) {
  try {
    return job.input !== identity(evidence(root, base, eligible(job.id)));
  } catch {
    // Its worker reports what is wrong with the evidence.
    return true;
  }
}
function selected(root, dir, base, task) {
  if (!task.automation || task.status !== 'ready') return false;
  const job = read(jobFile(dir, task.id));
  if (finished(root, job)) return false;
  const reason = !available(dir, task.id)
    ? 'waits for a path or a place that another worktree holds.'
    : job?.phase === 'blocked' && !reopened(root, base, job)
      ? `stays blocked. Read node swarm.mjs report ${task.id}.`
      : undefined;
  if (reason) console.log(task.id, reason);
  return !reason;
}
function select(root, dir, base, options) {
  if (options.resume) {
    const previous = read(runFile(dir));
    if (!previous) throw Error('No saved batch');
    return {
      ...previous,
      base,
      publish: options.publish,
      state: 'running',
      retryAt: undefined,
      deferred: undefined,
    };
  }
  const ids = options.ids.length
    ? options.ids
    : plan()
        .filter((t) => selected(root, dir, base, t))
        .map((t) => t.id);
  if (!ids.length) throw Error('No eligible automated tasks at this revision');
  for (const id of ids)
    if (!queue.some((t) => t.id === id && t.role !== 'human')) throw Error('Unknown or human task');
  return { ...options, ids: [...new Set(ids)], base, state: 'running' };
}

function sameFiles(root, base, files = {}) {
  const same = ([path, text]) => {
    try {
      return git(root, 'show', `${base}:${path}`) === text;
    } catch {
      return false;
    }
  };
  return Object.keys(files).length > 0 && Object.entries(files).every(same);
}

// A person can merge a finished task by hand while its worktree is still open. Commits that they
// added after the merge are new work.
function merged(root, job, base) {
  if (!job.lease || closed(root, job)) return false;
  const head = git(job.lease.path, 'rev-parse', 'HEAD').trim();
  return (
    (head === job.commit || contains(root, head, base)) &&
    (landed(root, job, base) || sameFiles(root, base, job.files))
  );
}

// A merge into develop moves the base, and a person can hand back a commit. Work continues when its
// evidence is unchanged, and the candidate is verified again. Changed evidence needs a new
// discovery, but keeps the worktree.
function carry(root, task, job, packet) {
  if (job.phase === 'published') return job;
  if (job.base !== packet.base && merged(root, job, packet.base))
    throw Error(
      `This change is already in develop. Run node swarm.mjs close ${task.id}. To add to it, commit more work and run node swarm.mjs refresh ${task.id}.`,
    );
  if (job.base === packet.base && !handedOver(root, job)) return job;
  if (job.input !== identity(packet)) {
    // Discarded work needs a decision too, but agents refresh can only record it after discovery.
    if (job.lease && !closed(root, job) && !clean(job.lease.path)) untouched(root, task, job);
    const { lease, commit } = job;
    return { ...createJob(packet), lease, commit, kept: record(job) };
  }
  // A merge elsewhere does not answer the question that blocked a task.
  if (job.phase === 'blocked') return job;
  if (['write', 'review', 'verify', 'commit', 'ready'].includes(job.phase)) {
    job.lease = advance(root, task, job);
    if (['commit', 'ready'].includes(job.phase)) job.phase = 'verify';
    if (job.files) {
      const files = candidate(job.lease.path, packet.base, task.scope);
      if (!Object.keys(files).length) job.phase = 'write';
      else if (digest(files) !== digest(job.files) && job.phase !== 'write') job.phase = 'review';
      job.files = files;
    }
  }
  job.base = packet.base;
  return job;
}

// Only the CLI invokes this. Injectable ports keep tests off the network and outside real accounts.
export async function supervise(root, options, ports) {
  return own(root, options.resume, (abort) => run(root, options, abort, ports));
}
export async function run(
  root,
  options,
  abort,
  ports = { subscription, verify, refresh, checkIssue, imageFor: ensureImage, publish },
) {
  const dir = directory(root);
  const monitor = setInterval(() => {
    if (command(dir) === 'stop') abort.abort();
  }, 200);
  let started;
  try {
    const base = git(root, 'rev-parse', 'HEAD').trim();
    const batch = select(root, dir, base, options);
    checkBase(root, base);
    // Save first. A restart on a newer develop resumes this batch, never the previous one.
    save(runFile(dir), batch);
    started = batch;
    ports.refresh(root, base);
    if (!batch.discoveryOnly && batch.ids.some(automated)) ports.imageFor(root, base);
    let interrupted = false,
      problems = 0;
    async function checkpoint() {
      while (!abort.signal.aborted && command(dir) === 'pause') await delay(250);
      return !interrupted && !abort.signal.aborted && command(dir) !== 'stop';
    }

    async function worker(id) {
      let job;
      const file = jobFile(dir, id);
      try {
        const saved = read(file);
        if (!batch.discoveryOnly && finished(root, saved)) {
          if (saved.phase === 'published') console.log(reviewFixes(saved));
          else
            console.log(
              `${id} was closed after its commit. Use node swarm.mjs retry ${id} to repeat it.`,
            );
          return;
        }
        const task = eligible(id);
        if (!available(dir, id, { discoveryOnly: batch.discoveryOnly }))
          throw Error('Task reserved or conflicts with an existing worktree');
        const packet = evidence(root, base, task);
        // Refuse before the branch or the saved job changes. Changed evidence is discovered again.
        if (
          batch.discoveryOnly &&
          saved &&
          !['discover', 'audit', 'discovered', 'blocked'].includes(saved.phase) &&
          (saved.phase === 'published' || saved.input === identity(packet))
        )
          throw Error('This task is already past discovery. Use report to read its assignment.');
        job = saved ?? createJob(packet);
        job = carry(root, task, job, packet);
        save(file, job);
        if (job.phase !== 'published' && job.input !== identity(packet))
          throw Error('Input changed. Review the saved job.');
        // Learn that the worktree cannot take the result before any model call.
        if (
          job.lease &&
          !batch.discoveryOnly &&
          ['discover', 'audit', 'discovered'].includes(job.phase)
        )
          replayable(root, task, job);
        delete job.lastError;
        job.issueHash = ports.checkIssue(root, task, job.issueHash);
        // Tools for one session. The writer can change the task paths. The reviewer only reads.
        const workspace = () => {
          const { phase } = job;
          if (!['write', 'review'].includes(phase)) return;
          const name = join(dir, 'sessions', `${id}-${phase}-${Date.now()}`);
          const config = {
            id,
            base,
            root: job.lease.path,
            branch: job.lease.branch,
            index: digest(gitPaths(job.lease.path, 'ls-files', '--stage', '-z')),
            modules: root,
            scope: scopes(task.scope),
            write: phase === 'write' ? scopes(task.scope) : [],
            image: ports.imageFor(root, base),
            log: `${name}.jsonl`,
          };
          save(`${name}.json`, config);
          return { file: `${name}.json`, log: config.log };
        };
        const io = {
          ask: async ({ client, model }, text) => {
            const reply = await ports.subscription(
              client,
              model,
              text,
              abort.signal,
              { dir, id, issue: task.issue, base, phase: job.phase },
              workspace(),
            );
            // The tools refuse another branch, so an answer from such a session says nothing about
            // the task. Collecting the files would also change the index of that branch.
            if (['write', 'review'].includes(job.phase)) onBranch(job.lease);
            return reply;
          },
          assign: () =>
            job.lease ? advance(root, task, job) : JSON.parse(agent(root, 'start', id)),
          context: () => ({
            context: JSON.parse(context(job.lease, task, job.proof).prompt),
            diff: steadily(job.lease, () => candidateDiff(job.lease.path, base)),
          }),
          collect: () => collect(root, task, job),
          verify: () =>
            ports.verify(root, job, abort.signal, (check, code, log) => {
              save(
                join(
                  dir,
                  'logs',
                  base,
                  `${id}-${job.codeAttempts}-${check.replaceAll(' ', '-')}.json`,
                ),
                { check, code, log },
              );
              event(dir, id, check, { code });
            }),
          commit: () => commit(root, task, job),
        };
        while (await checkpoint()) {
          checkBase(root, base);
          if (job.phase === 'published') return;
          if (job.phase === 'blocked') {
            problems++;
            return;
          }
          if (job.phase === 'ready') {
            intact(root, task, job);
            if (batch.publish) {
              job.pr = ports.publish(root, task, job);
              job.phase = 'published';
              save(file, job);
              event(dir, id, 'published', { commit: job.commit, pr: job.pr });
            }
            return;
          }
          if (job.phase === 'discovered') {
            ports.checkIssue(root, task, job.issueHash);
            validateApproval(packet, job.proof);
            save(proofFile(root, id), job.proof);
            if (batch.discoveryOnly || !task.automation) return;
          }
          if (['write', 'review', 'verify', 'commit'].includes(job.phase)) intact(root, task, job);
          if (job.phase === 'commit') ports.checkIssue(root, task, job.issueHash);
          const phase = job.phase;
          const client = ['discover', 'audit', 'write', 'review'].includes(phase)
            ? route(task, phase)
            : undefined;
          if (client) event(dir, id, 'session', { phaseName: phase, base, ...client });
          await step(job, packet, io);
          save(file, job);
          event(dir, id, job.phase, {
            base,
            discovery: job.proof?.receipt,
            attempts: [job.discoveryAttempts, job.codeAttempts],
            commit: job.commit,
          });
        }
      } catch (error) {
        if (abort.signal.aborted) return;
        const code = typeof error.code === 'string' ? error.code : 'CHECK';
        const message =
          heldBy(error) ??
          (error.status !== undefined
            ? 'External command failed. Check Git, GitHub access and the worktree.'
            : error.message.slice(0, 1000));
        if (job) {
          job.lastError = message;
          save(file, job);
        }
        event(dir, id, 'interrupted', { code, base });
        console.error(id, code, message);
        if (['LIMIT', 'AUTH', 'MOVED'].includes(code)) {
          if (interrupted !== 'AUTH') interrupted = code;
        } else problems++;
      }
    }
    let pending;
    do {
      problems = 0;
      pending = [...batch.ids];
      const active = new Map();
      const { discoveryOnly } = batch;
      // Another task of this batch holds the same paths or the last free place.
      const waits = (id) => {
        try {
          return (
            (discoveryOnly || !finished(root, read(jobFile(dir, id)))) &&
            !available(dir, id, { discoveryOnly, busy: queue.filter((t) => active.has(t.id)) }) &&
            available(dir, id, { discoveryOnly, ignore: batch.ids.filter((x) => x !== id) })
          );
        } catch {
          // The worker meets the same unreadable record and reports it.
          return false;
        }
      };
      async function slot() {
        while (pending.length && (await checkpoint())) {
          const id = pending.find((next) => !waits(next));
          if (id) {
            pending.splice(pending.indexOf(id), 1);
            active.set(
              id,
              worker(id).finally(() => active.delete(id)),
            );
            await active.get(id);
          } else if (active.size) await Promise.race(active.values());
          else return;
        }
      }
      // Never release the lock while another slot still works.
      const slots = await Promise.allSettled(Array.from({ length: batch.jobs }, slot));
      for (const { reason } of slots) if (reason) throw reason;
      if (interrupted !== 'LIMIT' || !batch.retryMinutes || batch.retried || abort.signal.aborted)
        break;
      batch.retryAt = Date.now() + batch.retryMinutes * 60000;
      batch.retried = true;
      batch.state = 'cooldown';
      save(runFile(dir), batch);
      while (Date.now() < batch.retryAt && !abort.signal.aborted) await delay(500);
      interrupted = false;
      batch.state = 'running';
      delete batch.retryAt;
      save(runFile(dir), batch);
    } while (!abort.signal.aborted);
    batch.state =
      abort.signal.aborted || command(dir) === 'stop'
        ? 'stopped'
        : interrupted || (problems ? 'needs attention' : pending.length ? 'waiting' : 'finished');
    if (pending.length && !interrupted && batch.state !== 'stopped') {
      batch.deferred = pending;
      console.log(
        `${pending.join(', ')} waits for another task of this batch. Merge and close that task, then resume.`,
      );
    }
    save(runFile(dir), batch);
    if (!['finished', 'waiting'].includes(batch.state))
      throw failure(
        batch.state === 'stopped' ? 'STOP' : interrupted,
        `Batch ${batch.state}. Inspect node swarm.mjs status.`,
      );
  } finally {
    clearInterval(monitor);
    // Only a process that was killed leaves a running batch behind.
    if (ongoing(started)) save(runFile(dir), { ...started, state: 'interrupted' });
  }
}
