// One image per trusted base. Each verification stage gets a fresh container.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { mutations, project } from '../../agents/config.mjs';
import { isTest, plan, queue, scopeViolations, testAsset } from '../../agents/plan.mjs';
import { exercise, mutate } from '../mutations.mjs';
import { inspectTest, suite } from '../testing.mjs';
import { maintained } from './candidate.mjs';

function target(name) {
  if (
    typeof name !== 'string' ||
    !project.writableRoots.includes(name.split('/')[0]) ||
    name.split('/').some((s) => !s || s === '.' || s === '..') ||
    maintained(name) ||
    !resolve(name).startsWith(process.cwd() + '/')
  )
    throw Error('Invalid candidate path');
  let current = name;
  while (current !== '.') {
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink())
      throw Error('Link in candidate path');
    current = dirname(current);
  }
  return name;
}

export async function check({ id, mode, files, check, path, changed = [] }) {
  plan();
  if (mode === 'smoke') return exercise();
  const task = queue.find((t) => t.id === id);
  if (!task?.automation || !files || scopeViolations(Object.keys(files), task.scope).length)
    throw Error('Unknown task or files outside its scope');
  for (const [name, text] of Object.entries(files)) {
    target(name);
    if (text === null && mode === 'control') rmSync(name, { force: true });
    else if (typeof text === 'string') {
      mkdirSync(dirname(name), { recursive: true });
      writeFileSync(name, text);
    } else throw Error('Expected text');
  }
  if (mode === 'check') {
    if (check === 'verify') return suite();
    if (check !== 'test' || !isTest(path)) throw Error('Unknown check or test path');
    execFileSync(process.execPath, ['--test', target(path)], { stdio: 'inherit' });
    return;
  }
  const { tests, control } = task.automation;
  if (mode === 'verify') {
    suite('.', tests);
    for (const test of tests) await inspectTest(test);
    return;
  }
  if (mode !== 'control') throw Error('Unknown mode');
  if (control !== 'base') {
    const change = mutations[control];
    const file = target(change.path);
    if (testAsset(file)) throw Error('Mutate the implementation only');
    writeFileSync(file, mutate(readFileSync(file, 'utf8'), change));
  }
  const implementation = control === 'base' ? changed : [];
  if (scopeViolations(implementation, task.scope).length || implementation.some(testAsset))
    throw Error('Invalid implementation paths');
  for (const test of tests)
    console.log('Detected defect in', await inspectTest(test, '.', true, implementation));
}

if (import.meta.main) {
  if (process.cwd() !== '/workspace' || existsSync('.git') || !process.getuid?.())
    throw Error('Run only in the disposable verifier image');
  await check(JSON.parse(readFileSync(0, 'utf8')));
}
