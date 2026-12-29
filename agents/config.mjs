import { readFileSync } from 'node:fs';

// All executable modules load this file, including direct test and mutation commands.
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 24 || (major === 24 && minor < 2) || typeof import.meta.main !== 'boolean')
  throw Error('Use Node.js 24.2 or newer. These scripts require import.meta.main.');

const read = (file) => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
export const project = read('./project.json');
export const mutations = read('./mutations.json');

export function validRepo(name) {
  return (
    typeof name === 'string' &&
    /^[a-z0-9][a-z0-9-]*\/[a-z0-9_][a-z0-9_.-]*$/i.test(name) &&
    !name.endsWith('.git')
  );
}
export function repository() {
  if (!validRepo(project.repository))
    throw Error('Configure this copy with node swarm.mjs init OWNER/REPO before live use.');
  return project.repository;
}
export function validateProject() {
  if (project.repository !== null) repository();
  const { otherTests = [] } = project;
  if (!Array.isArray(otherTests) || !otherTests.every((rule) => {
    if (typeof rule !== 'string') return false;
    const parts = rule.split('/');
    if (parts.at(-1) === '**') parts.pop();
    else if (!/\.(test|spec)\.[cm]?[jt]sx?$/.test(rule)) return false;
    return parts.length && parts.every((part) =>
      part && part !== '.' && part !== '..' && !/[*?\\\r\n]/.test(part));
  })) throw Error('Use relative test paths or a directory such as legacy/** in otherTests.');
  for (const client of ['claude', 'codex']) {
    const model = project.models?.[client];
    if (typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(model))
      throw Error('Expected a model ID or "default" for ' + client);
  }
  for (const [model, rate] of Object.entries(project.prices)) {
    if (
      model === 'default' ||
      !['input', 'output', 'read', 'write', 'hour'].every(
        (key) => Number.isSafeInteger(rate[key]) && rate[key] >= 0,
      )
    )
      throw Error(
        'Use an explicit model ID and five nonnegative integer rates in nanodollars per token.',
      );
  }
  if (
    !Array.isArray(project.writableRoots) ||
    !project.writableRoots.length ||
    !project.writableRoots.every(
      (p) =>
        /^[a-z][a-z0-9_-]*$/.test(p) &&
        !['agents', 'tools', 'checks', 'node_modules', 'examples'].includes(p),
    )
  )
    throw Error('Use dedicated top-level source and test directories for writes.');
}
validateProject();
