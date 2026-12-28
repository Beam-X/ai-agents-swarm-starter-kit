// One image per trusted base. Each verification stage gets a fresh container.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { mutations, project } from '../../agents/config.mjs';
import { isTest, plan, queue, scopeViolations, testAsset } from '../../agents/plan.mjs';
import { exercise, mutate } from '../mutations.mjs';
import { inspectTest, projectCases, projectTests, suite } from '../testing.mjs';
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

function apply(files, allowRemoval) {
  for (const [name, text] of Object.entries(files)) {
    target(name);
    if (text === null && allowRemoval) rmSync(name, { force: true });
    else if (typeof text === 'string') {
      mkdirSync(dirname(name), { recursive: true });
      writeFileSync(name, text);
    } else throw Error('Expected text');
  }
}

// Original tests run in fresh Node processes against the candidate implementation.
// Compare names as a multiset so replacing a case or dropping a duplicate is visible.
async function verifyTests(task, originals, changed) {
  const { tests } = task.automation;
  const files = projectTests('.', tests);
  const candidate = await projectCases(files, { required: tests });
  const assets = Object.keys(originals);
  const compare = (assets.some((path) => !isTest(path)) ? files : assets)
    .filter((path) => originals[path] !== null);
  apply(originals, true);
  const allowed = [...(task.retiredTests ?? [])];
  const previous = await projectCases(compare, { original: true, changed, retiredTests: allowed });
  const problems = [];
  for (const path of compare) {
    const current = candidate.get(path).map((row) => row.name);
    for (const { name, failed } of previous.get(path)) {
      const index = current.indexOf(name);
      if (index >= 0) current.splice(index, 1);
      if (!failed && index >= 0) continue;
      const reason = allowed.findIndex((entry) => entry.path === path && entry.name === name);
      if (reason >= 0) allowed.splice(reason, 1);
      else problems.push(`${path} / ${name} (${failed ? 'original case failed' : 'removed or skipped'})`);
    }
  }
  if (problems.length) throw Error('Restore original tests or obtain a reviewed reason:\n' + problems.join('\n'));
  if (allowed.length) throw Error('Unused test retirement: ' + allowed[0].name);
}

export async function check({ id, mode, files, check, path, changed, originalTests = {} }) {
  plan();
  if (mode === 'smoke') return exercise();
  const task = queue.find((t) => t.id === id);
  if (!task?.automation || !files || scopeViolations(Object.keys(files), task.scope).length)
    throw Error('Unknown task or files outside its scope');
  changed ??= mode === 'verify' ? Object.keys(files).filter((name) => !testAsset(name)) : [];
  if (!Array.isArray(changed) || changed.some((name) => typeof name !== 'string' || testAsset(name)) ||
      scopeViolations(changed, task.scope).length)
    throw Error('Invalid implementation paths');
  if (mode === 'verify') {
    // CI starts with the merged checkout and supplies the old files. Live jobs start on the base.
    const paths = Object.keys(originalTests);
    if (!paths.every(testAsset) || scopeViolations(paths, task.scope).length)
      throw Error('Invalid original test paths');
    for (const name of Object.keys(files).filter(testAsset))
      originalTests[name] = existsSync(target(name)) ? readFileSync(name, 'utf8') : null;
  }
  apply(files, mode === 'control');
  if (mode === 'check') {
    if (check === 'verify') return suite();
    if (check !== 'test' || !isTest(path)) throw Error('Unknown check or test path');
    execFileSync(process.execPath, ['--test', target(path)], { stdio: 'inherit' });
    return;
  }
  const { tests, control } = task.automation;
  if (mode === 'verify') return verifyTests(task, originalTests, changed);
  if (mode !== 'control') throw Error('Unknown mode');
  if (control !== 'base') {
    const change = mutations[control];
    const file = target(change.path);
    if (testAsset(file)) throw Error('Mutate the implementation only');
    writeFileSync(file, mutate(readFileSync(file, 'utf8'), change));
  }
  const implementation = control === 'base' ? changed : [];
  for (const test of tests)
    console.log('Detected defect in', await inspectTest(test, '.', true, implementation));
}

if (import.meta.main) {
  if (process.cwd() !== '/workspace' || existsSync('.git') || !process.getuid?.())
    throw Error('Run only in the disposable verifier image');
  await check(JSON.parse(readFileSync(0, 'utf8')));
}
