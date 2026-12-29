// One process owns the clone. The lock file holds its process ID.
import {
  linkSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { save } from './evidence.mjs';

export const handover = 'AGENT_SWARM_HANDOVER';
const lockFile = (dir) => join(dir, 'pid');
// The system can give the ID of a killed process to another program.
export const holder = (dir) =>
  `process ${owner(dir) ?? '(already gone)'}. If that process is another program, delete ${lockFile(dir)} and try again.`;
const owned = (dir) => Error(`A supervisor already owns this clone as ${holder(dir)}`);

function owner(dir) {
  let text;
  try {
    text = readFileSync(lockFile(dir), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const pid = Number(text);
  if (!Number.isSafeInteger(pid) || pid < 1) throw Error('Inspect incomplete swarm lock');
  return pid;
}
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // A process of another user cannot be signalled, but it exists.
    return error.code !== 'ESRCH';
  }
}
export function running(dir) {
  const pid = owner(dir);
  return pid !== undefined && alive(pid);
}
// A supervisor that restarts on a newer develop waits for the new process and hands over its lock.
export const inherits = (dir) => !!process.env[handover] && owner(dir) === process.ppid;

// A link never replaces a file, and the lock appears together with its content.
function claim(dir) {
  const own = `${lockFile(dir)}.${process.pid}`;
  writeFileSync(own, String(process.pid), { mode: 0o600 });
  try {
    linkSync(own, lockFile(dir));
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  } finally {
    rmSync(own, { force: true });
  }
}
// Only one process at a time may replace a lock that exists. It checks the owner again inside.
function exclusively(dir, work) {
  const guard = `${lockFile(dir)}.recovery`;
  try {
    mkdirSync(guard);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw Error(
      `Another process is taking over this clone. Try again. If no swarm is running, delete ${guard} first.`,
    );
  }
  try {
    return work();
  } finally {
    rmdirSync(guard);
  }
}
// Returns true for a lock that the previous process of a restart handed over. `interrupted` tells
// whether the lock of a killed process belongs to a batch that a person has to resume.
export function acquire(dir, interrupted) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (claim(dir)) return false;
  if (!inherits(dir) && running(dir)) throw owned(dir);
  return exclusively(dir, () => {
    if (inherits(dir)) {
      save(lockFile(dir), process.pid);
      return true;
    }
    const pid = owner(dir);
    if (pid !== undefined) {
      if (alive(pid)) throw owned(dir);
      if (interrupted())
        throw Error('Interrupted supervisor. Inspect status and resume explicitly.');
      unlinkSync(lockFile(dir));
    }
    // Without the old lock a new process can be faster.
    if (!claim(dir)) throw owned(dir);
    return false;
  });
}
export function release(dir) {
  if (owner(dir) === process.pid) unlinkSync(lockFile(dir));
}
