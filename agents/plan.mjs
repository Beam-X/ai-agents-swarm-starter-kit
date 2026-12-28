import { project, mutations } from './config.mjs';
import { readFileSync } from 'node:fs';
import { link, taskBranch } from './workflow.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
export const queue = JSON.parse(read('./queue.json'));
export const state = JSON.parse(read('./state.json'));
const requireThat = (ok, message) => {
  if (!ok) throw Error(message);
};
const object = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

// One path, or a list when a change crosses modules. Conflicting tasks never run together.
export const scopes = (scope) => [scope].flat();
// The default adapter uses the Node test runner. Only code in tests/ travels to a base control.
export const testAsset = (path) => path.startsWith('tests/');
export const isTest = (path) =>
  typeof path === 'string' &&
  /^tests\/(?:[\w-]+\/)*[\w.-]+\.test\.[cm]?js$/.test(path) &&
  !path.includes('..');
const source = (path) =>
  typeof path === 'string' && /^[\w-]+(?:\/[\w.-]+)+$/.test(path) && !path.includes('..');

// Queue entries with these fields can run unattended. A reviewed planning change adds them.
function checkAutomation({ role, scope, automation: a }) {
  requireThat(
    role !== 'human' &&
      scopes(scope).every(
        (path) => source(path) && project.writableRoots.includes(path.split('/')[0]),
      ),
    'Automation requires files or subdirectories in the configured writable roots',
  );
  requireThat(
    object(a) &&
      Object.keys(a).sort().join() === 'check,commit,context,control,required,tests' &&
      [a.check, a.commit].every((text) => typeof text === 'string' && text.trim()) &&
      a.commit.length <= 72 &&
      /^[a-z-]+$/.test(a.control),
    'Automation needs check, commit, context, control, required and tests',
  );
  requireThat(
    Array.isArray(a.tests) &&
      a.tests.length > 0 &&
      a.tests.every(isTest) &&
      Array.isArray(a.required) &&
      a.required.length > 0 &&
      a.required.every(source) &&
      Array.isArray(a.context) &&
      a.context.every(source),
    'Name tests/*.test.js files and tracked evidence paths',
  );
  requireThat(
    a.control === 'base' || Object.hasOwn(mutations, a.control),
    'Choose base or a reviewed mutation from agents/mutations.json',
  );
  requireThat(
    !/[\r\n]/.test(a.commit) &&
      a.tests.every(
        (file) =>
          !scopeViolations([file], scope).length ||
          a.context.includes(file) ||
          a.required.includes(file),
      ),
    'List protected test files in the evidence and use a single-line commit subject',
  );
}

export function plan(tasks = queue, records = state, active = []) {
  const ids = new Set();
  const issues = new Set();
  for (const t of tasks) {
    requireThat(/^[A-Z]+-\d+$/.test(t.id) && !ids.has(t.id), 'Invalid or duplicate task');
    ids.add(t.id);
    requireThat(
      Number.isSafeInteger(t.issue) && t.issue > 0 && !issues.has(t.issue),
      'Each task requires a distinct GitHub issue',
    );
    issues.add(t.issue);
    requireThat(
      t.role === 'human' ? t.writer === null : ['claude', 'codex'].includes(t.writer),
      'Invalid assignment',
    );
    requireThat(
      t.playbooks.every((book) => /^[a-z-]+$/.test(book)),
      'Invalid playbook',
    );
    const paths = scopes(t.scope);
    requireThat(
      paths.length > 0 &&
        paths.every(
          (path) => /^[\w-]+(?:\/[\w.-]+)*$/.test(path) && !path.split('/').includes('..'),
        ) &&
        (paths.length === 1 || !paths.includes('read-only')),
      'Invalid scope',
    );
    requireThat(
      [t.inputs, t.objective, t.evidence, t.role].every((v) => typeof v === 'string' && v.trim()) &&
        Array.isArray(t.dependencies),
      'Task needs inputs, objective, evidence, role and dependencies',
    );
    if (t.automation) checkAutomation(t);
    else if (t.role !== 'human')
      requireThat(
        t.sources?.length > 0 && t.sources.every(source),
        'Discovery tasks need tracked sources',
      );
    if (t.retiredTests !== undefined)
      requireThat(
        Array.isArray(t.retiredTests) && t.retiredTests.every((entry) =>
          object(entry) && t.automation?.tests.includes(entry.path) &&
          !scopeViolations([entry.path], t.scope).length &&
          [entry.name, entry.reason].every((v) =>
            typeof v === 'string' && v.trim() && !/[\r\n]/.test(v)) &&
          entry.reason.trim().length >= 12),
        'Each retired test needs an assigned test file, original name and explicit reason',
      );
  }
  requireThat(
    object(records) && Object.keys(records).every((k) => k === 'accepted' || k === 'blocked'),
    'Invalid state',
  );
  const { accepted, blocked } = records;
  requireThat(object(accepted) && object(blocked), 'Missing evidence registers');
  const seen = new Set();
  for (const bucket of [accepted, blocked])
    for (const [id, value] of Object.entries(bucket)) {
      requireThat(
        ids.has(id) && !seen.has(id) && typeof value === 'string' && value.trim(),
        `Invalid evidence ${id}`,
      );
      seen.add(id);
    }
  const done = new Set();
  while (done.size < ids.size) {
    const before = done.size;
    for (const t of tasks) if (t.dependencies.every((id) => done.has(id))) done.add(t.id);
    requireThat(done.size > before, 'Missing dependency or cycle');
  }
  return tasks.map((t) => {
    const missing = t.dependencies.filter((d) => !accepted[d]);
    requireThat(
      !accepted[t.id] || missing.length === 0,
      `Missing accepted prerequisites for ${t.id}`,
    );
    const busy = active.some((lease) => lease.id === t.id);
    const conflict = active.some((lease) => overlap(lease.scope, t.scope));
    const status = busy
      ? 'active'
      : accepted[t.id]
        ? 'recorded'
        : blocked[t.id]
          ? 'blocked'
          : missing.length
            ? 'waiting'
            : t.role === 'human'
              ? 'decision'
              : conflict
                ? 'busy'
                : 'ready';
    return { ...t, status, reason: blocked[t.id] || missing.join(', ') };
  });
}

function inside(path, scope) {
  return path === scope || (!/\.\w+$/.test(scope) && path.startsWith(`${scope}/`));
}
function overlap(first, second) {
  return scopes(first).some((a) =>
    scopes(second).some(
      (b) => a !== 'read-only' && b !== 'read-only' && (inside(a, b) || inside(b, a)),
    ),
  );
}

export function scopeViolations(files, scope) {
  return files.filter(
    (file) =>
      scope === 'read-only' ||
      !scopes(scope).some((path) => inside(file, path)) ||
      file.split('/').includes('..'),
  );
}

// The parts of the contract and playbooks that apply inside a session without Git access.
export function guidance(task) {
  const contract = read('../AGENTS.md').split(/^(?=## )/m);
  const rules = ['## Feature tests', '## Limits'].map((heading) => {
    const section = contract.find((part) => part.startsWith(`${heading}\n`));
    requireThat(section, `AGENTS.md needs ${heading}`);
    return section.trim();
  });
  return [...rules, ...task.playbooks.map((p) => read(`./playbooks/${p}.md`).trim())].join('\n\n');
}

export function retirements(task) {
  return (task.retiredTests ?? []).map(({ path, name, reason }) =>
    `Retire \`${path}\` / ${name} — ${reason}`);
}

// The issue must repeat the reviewed queue entry, so print it instead of copying by hand.
export function issueText(task) {
  const list = (values) => values.map((value) => `- ${value}`).join('\n');
  return [
    `[${task.id}] ${task.objective.split('. ')[0].replace(/\.$/, '')}`,
    ['## Outcome', task.objective],
    ['## Acceptance', task.evidence],
    ['## Inputs', task.inputs],
    ['## Allowed paths', list(scopes(task.scope).map((path) => `\`${path}\``))],
    ['## Dependencies', task.dependencies.length ? list(task.dependencies) : 'None'],
    ['## Automated tests', list(task.automation?.tests ?? ['Name them during discovery'])],
    ...retirements(task),
  ]
    .flat()
    .join('\n\n');
}
export function brief(task, base) {
  requireThat(
    task?.status === 'ready' && task.writer,
    'Task unavailable or needs a human decision',
  );
  return [
    read('../AGENTS.md'),
    `# ${task.id} / ${task.role} / ${task.writer}`,
    `Issue #${task.issue} · ${link(task.issue)}`,
    `Base revision ${base}. Allowed scope ${scopes(task.scope).join(', ')}.`,
    task.scope === 'read-only'
      ? 'Return findings to the maintainer. Leave the branch unchanged.'
      : `Work on ${taskBranch(task)} from develop. Make small local commits ending in (#${task.issue}). The coordinator opens the PR into develop with Refs #${task.issue}.`,
    task.inputs,
    task.objective,
    task.evidence,
    `Dependency evidence ${JSON.stringify(task.dependencies.map((k) => [k, state.accepted[k]]))}`,
    ...task.playbooks.map((p) => read(`./playbooks/${p}.md`)),
  ].join('\n\n');
}
