import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { directory, git } from '../tools/swarm/evidence.mjs';
import { own } from '../tools/swarm/supervisor.mjs';

// Holds a process before file operation number STOP on the lock, until the test lets it go on. With
// RELEASED it first waits where it found the lock taken, and counts from there.
const hook = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const { LOCK, SIGNALS, STOP, RELEASED } = process.env;
const { existsSync, writeFileSync } = fs;
const never = new Int32Array(new SharedArrayBuffer(4));
function hold(name) {
  writeFileSync(SIGNALS + '/held-' + name, '');
  while (!existsSync(SIGNALS + '/continue-' + name)) {
    if (!existsSync(SIGNALS)) process.exit(1);
    Atomics.wait(never, 0, 0, 10);
  }
}
let count = RELEASED ? -Infinity : 0;
for (const name of Object.keys(fs).filter((key) => key.endsWith('Sync'))) {
  const original = fs[name];
  fs[name] = (...args) => {
    if (!args.some((arg) => typeof arg === 'string' && arg.startsWith(LOCK))) return original(...args);
    if (++count === Number(STOP)) hold('operation');
    try {
      return original(...args);
    } catch (error) {
      if (error.code === 'EEXIST' && count < 0) {
        hold('taken');
        count = 0;
      }
      throw error;
    }
  };
}
syncBuiltinESMExports();
`;
const contender = `
import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const { NAME, ROOT, SIGNALS, SUPERVISOR } = process.env;
const { own } = await import(SUPERVISOR);
const report = (result) => writeFileSync(SIGNALS + '/' + NAME, result);
try {
  await own(ROOT, false, async () => {
    report('entered');
    while (existsSync(SIGNALS) && !existsSync(SIGNALS + '/leave')) await delay(10);
  });
} catch (error) {
  report(error.message);
}
`;
// The first process of a restart. It owns the lock and waits for the next one.
const predecessor = `
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.LOCK, String(process.pid));
spawnSync(process.execPath, process.argv.slice(2), { stdio: 'inherit' });
`;

// Hold one process at one operation, let a second one try, then let the first go on.
async function contend(t, stop, { existing, released, restart }) {
  const tmp = mkdtempSync(join(tmpdir(), 'swarm-lock-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const [root, signals] = [join(tmp, 'repo'), join(tmp, 'signals')];
  mkdirSync(signals);
  git(tmp, 'init', root);
  const lock = join(directory(root), 'pid');
  mkdirSync(directory(root));
  if (existing) writeFileSync(lock, String(existing));
  const files = { hook, contender, predecessor };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(tmp, `${name}.mjs`), text);
  const signal = (name) => writeFileSync(join(signals, name), '');
  const until = async (...names) => {
    for (;;) {
      const found = names.find((name) => existsSync(join(signals, name)));
      if (found) return found;
      await delay(10);
    }
  };
  const start = (name, env, before = []) => {
    const args = [
      '--import',
      pathToFileURL(join(tmp, 'hook.mjs')).href,
      join(tmp, 'contender.mjs'),
    ];
    const child = spawn(process.execPath, [...before, ...args], {
      stdio: 'inherit',
      env: {
        ...process.env,
        NAME: name,
        ROOT: root,
        LOCK: lock,
        SIGNALS: signals,
        SUPERVISOR: pathToFileURL(resolve('tools/swarm/supervisor.mjs')).href,
        ...env,
      },
    });
    t.after(() => child.kill('SIGKILL'));
    return child;
  };
  const env = { STOP: stop, ...(released && { RELEASED: 1 }) };
  const first = restart
    ? start('first', { ...env, AGENT_SWARM_HANDOVER: '1' }, [join(tmp, 'predecessor.mjs')])
    : start('first', env);
  if (released && (await until('held-taken', 'first')) !== 'first') {
    rmSync(lock);
    signal('continue-taken');
  }
  const held = (await until('held-operation', 'first')) !== 'first';
  if (held) {
    if (restart) {
      first.kill('SIGKILL');
      await new Promise((done) => first.once('exit', done));
    }
    start('second', {});
    await until('second');
    signal('continue-operation');
    await until('first');
  }
  const results = ['first', ...(held ? ['second'] : [])].map((name) =>
    readFileSync(join(signals, name), 'utf8'),
  );
  signal('leave');
  return { held, results };
}
const dead = spawnSync(process.execPath, ['-e', '']).pid;
const situations = {
  'an unused clone': {},
  'the lock of a killed process': { existing: dead },
  'a lock that its owner releases meanwhile': { existing: process.pid, released: true },
  'a restart whose first process is killed': { restart: true },
};
for (const [name, situation] of Object.entries(situations))
  test(`two processes never share the clone, starting from ${name}`, async (t) => {
    for (let stop = 1; ; stop++) {
      const { held, results } = await contend(t, stop, situation);
      const entered = results.filter((result) => result === 'entered').length;
      assert.equal(entered, 1, `operation ${stop}: ${results.join(' / ')}`);
      if (held) continue;
      assert.ok(stop > 3);
      return;
    }
  });

test('a lock names its process, also when that process belongs to someone else', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'swarm-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init');
  const lock = join(directory(root), 'pid');
  mkdirSync(directory(root));
  // Process 1 always runs. Without root rights it cannot be signalled.
  writeFileSync(lock, '1');
  await assert.rejects(own(root, false), (error) => {
    assert.match(error.message, /already owns this clone as process 1\./);
    assert.ok(error.message.includes(lock));
    return true;
  });
  // A resume can only leave a request, so it says who should answer.
  writeFileSync(join(directory(root), 'batch.json'), '{"state":"running"}');
  const { mock } = t.mock.method(console, 'log', () => {});
  await own(root, true);
  const [message] = mock.calls[0].arguments;
  assert.match(message, /^Requested run from process 1\./);
  assert.ok(message.includes(lock));
  assert.equal(readFileSync(lock, 'utf8'), '1');
});
