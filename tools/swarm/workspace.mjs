// Model Context Protocol server for one coding or review session, over stdio.
// The supervisor writes the config file. The model only chooses tool arguments.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { digest } from '../../agents/discovery.mjs';
import { scopeViolations } from '../../agents/plan.mjs';
import { candidate, gitPaths, maintained } from './candidate.mjs';
import { onBranch, steadily } from './evidence.mjs';
import { checks, runCheck } from './sandbox.mjs';

const text = { type: 'string' };
const line = { type: 'integer', minimum: 1 };
const tool = (name, description, properties, required, readOnlyHint = true) => ({
  name,
  description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
  annotations: { readOnlyHint, destructiveHint: false, openWorldHint: false },
});
const readers = [
  tool('list_files', 'List repository files, or one installed package under node_modules.', {
    path: { ...text, description: 'Directory relative to the repository root' },
  }),
  tool(
    'search',
    'Search repository files with an extended regular expression.',
    { pattern: text, path: text },
    ['pattern'],
  ),
  tool(
    'read_file',
    'Read numbered lines from a repository file or an installed package. Returns at most 600 lines.',
    { path: text, first: line, last: line },
    ['path'],
  ),
];
const runner = tool(
  'run_check',
  'Run one check on the current changes in an offline container. Use "test" with a path or "verify" for the suite. A check can take several minutes, so wait for its result.',
  { check: { type: 'string', enum: checks }, path: text },
  ['check'],
);
const writers = [
  tool(
    'edit_file',
    'Replace one exact, unique piece of text in a file within the task scope.',
    { path: text, old: text, new: text },
    ['path', 'old', 'new'],
    false,
  ),
  tool(
    'write_file',
    'Create a file, or replace all text of a file that you have read completely, within the task scope.',
    { path: text, content: text },
    ['path', 'content'],
    false,
  ),
];

export function toolsFor(config) {
  return [...readers, ...(config.image ? [runner] : []), ...(config.write.length ? writers : [])];
}

function valid(path) {
  if (
    typeof path !== 'string' ||
    !/^[\w@()[\]. +-]+(?:\/[\w@()[\]. +-]+)*$/.test(path) ||
    path.split('/').some((part) => /^\.{1,2}$|^\.git$/i.test(part))
  )
    throw Error('Use a path relative to the repository root');
  return path;
}
// Installed packages help with API types. They come from the trusted checkout and stay read-only.
function dependency(config, path) {
  if (!path.split('/').includes('node_modules')) return;
  const store = join(realpathSync(config.modules), 'node_modules');
  const real = realpathSync(join(config.modules, path));
  if (real !== store && !real.startsWith(store + sep)) throw Error('Not an installed package');
  return real;
}
function tracked(config, path) {
  const full = join(config.root, path);
  if (
    !gitPaths(
      config.root,
      'ls-files',
      '--cached',
      '--others',
      '--exclude-standard',
      '-z',
      '--',
      path,
    ).includes(path) ||
    !existsSync(full)
  )
    throw Error('No such repository file');
  if (realpathSync(full) !== join(realpathSync(config.root), path) || !lstatSync(full).isFile())
    throw Error('Links are not available');
  return full;
}
// An ignored file would never reach the scope check or the reviewer.
function ignored(config, path) {
  return spawnSync('git', ['-C', config.root, 'check-ignore', '-q', '--', path]).status !== 1;
}
function writable(config, path) {
  if (scopeViolations([path], config.write).length)
    throw Error(`Outside the task scope. You can change: ${config.write.join(', ')}`);
  if (maintained(path)) throw Error('Only a maintainer changes package and tool settings');
  const full = join(config.root, path);
  let parent = dirname(full);
  while (!existsSync(parent)) parent = dirname(parent);
  const root = realpathSync(config.root);
  if (realpathSync(parent) !== join(root, parent.slice(config.root.length)))
    throw Error('Links are not available');
  if (existsSync(full)) tracked(config, path);
  else if (ignored(config, path)) throw Error('Git ignores this path');
  return full;
}
// What the session knows of each file: its text, and the lines that no answer has shown yet.
const seen = new Map();
// Nothing for a file it never read, which may be new. A partly read file never matches.
function known(full) {
  const file = seen.get(full);
  return file?.hidden.size ? null : file?.text;
}
function show(full, content, first, last) {
  const total = content.split('\n').length;
  if (seen.get(full)?.text !== content)
    seen.set(full, {
      text: content,
      hidden: new Set(Array.from({ length: total }, (_, i) => i + 1)),
    });
  for (let i = first; i <= last; i++) seen.get(full).hidden.delete(i);
}
const current = (full) => (existsSync(full) ? readFileSync(full, 'utf8') : undefined);
function store(config, full, content, expected) {
  if (typeof content !== 'string' || content.length > 200_000 || content.includes('\0'))
    throw Error('Write text of at most 200000 characters');
  // A person can switch the branch or edit the file at any time, so check right before the write.
  sessionGuard(config);
  if (current(full) !== expected)
    throw Error(
      'Read all of its current text first, or change a part with edit_file. If the file no longer exists, a person removed it.',
    );
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

const lease = ({ root, branch }) => ({ path: root, branch });
// A worker edits the worktree only. A changed Git index belongs to a different operation.
function sessionGuard(config) {
  onBranch(lease(config));
  if (config.index && config.index !== digest(gitPaths(config.root, 'ls-files', '--stage', '-z')))
    throw Error('The task index changed during this session. Inspect the worktree and resume.');
}
const handlers = {
  list_files(config, { path }) {
    const real = path && dependency(config, valid(path));
    if (real)
      return readdirSync(real, { withFileTypes: true })
        .map((entry) => entry.name + (entry.isFile() ? '' : '/'))
        .slice(0, 500)
        .join('\n');
    const args = ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--'];
    const files = steadily(lease(config), () =>
      gitPaths(config.root, ...args, ...(path ? [path] : [])),
    );
    const rest = files.length > 500 ? `\n${files.length - 500} more. Choose a directory.` : '';
    return files.slice(0, 500).join('\n') + rest || 'No files';
  },
  search(config, { pattern, path }) {
    if (typeof pattern !== 'string' || !pattern || pattern.length > 300)
      throw Error('Use a pattern of 1 to 300 characters');
    const find = () =>
      execFileSync(
        'git',
        [
          '-C',
          config.root,
          '--literal-pathspecs',
          'grep',
          '-nIE',
          '--no-color',
          '--untracked',
        ].concat(['-e', pattern, '--'], path ? [valid(path)] : []),
        {
          encoding: 'utf8',
          timeout: 15000,
          maxBuffer: 8_000_000,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
    let out;
    try {
      out = steadily(lease(config), find);
    } catch (error) {
      if (error.status === undefined) throw error;
      if (error.status === 1) return 'No matches';
      throw Error('Search failed. Simplify the pattern.');
    }
    const rows = out.trimEnd().split('\n');
    const rest = rows.length > 200 ? `\n${rows.length - 200} more matches. Narrow the search.` : '';
    return (
      rows
        .slice(0, 200)
        .map((row) => row.slice(0, 300))
        .join('\n') + rest
    );
  },
  read_file(config, { path, first = 1, last = first + 599 }) {
    const installed = dependency(config, valid(path));
    const full = installed ?? join(config.root, path);
    const load = () => readFileSync(installed ?? tracked(config, path), 'utf8');
    const content = installed ? load() : steadily(lease(config), load);
    const lines = content.split('\n');
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first)
      throw Error('Use line numbers starting at 1');
    const shown = [];
    let size = 0;
    for (const row of lines.slice(first - 1, Math.min(last, first + 599))) {
      const next = `${first + shown.length}\t${row}`;
      size += next.length + 1;
      if (size > 40000 && shown.length) break;
      shown.push(next);
    }
    const end = first + shown.length - 1;
    const body = shown.join('\n');
    // A single line can be too long to show. It stays hidden, so only edit_file can change it.
    if (!installed) show(full, content, first, body.length > 40000 ? 0 : end);
    return `${body.slice(0, 40000)}\nLines ${first}-${end} of ${lines.length}`;
  },
  edit_file(config, { path, old, new: next }) {
    const full = writable(config, valid(path));
    const before = readFileSync(tracked(config, path), 'utf8');
    if (typeof old !== 'string' || !old || before.split(old).length !== 2)
      throw Error('The old text must match exactly once. Read the file and include more context.');
    const after = before.split(old).join(next);
    store(config, full, after, before);
    // The session knows the new text only if it knew the old one.
    if (known(full) === before) show(full, after, 1, after.split('\n').length);
    return `Updated ${path}`;
  },
  write_file(config, { path, content }) {
    const full = writable(config, valid(path));
    store(config, full, content, known(full));
    show(full, content, 1, content.split('\n').length);
    return `Wrote ${path}`;
  },
  async run_check(config, { check, path }, signal) {
    const files = steadily(lease(config), () => candidate(config.root, config.base, config.scope));
    const result = await runCheck(config, { check, path, files }, signal);
    return `Exit code ${result.code}\n${result.log.slice(-12000)}`;
  },
};

export async function call(config, name, args = {}, signal) {
  if (!toolsFor(config).some((entry) => entry.name === name)) throw Error('Unknown tool');
  // On another branch the files belong to a person. The model may neither read nor change them.
  sessionGuard(config);
  return handlers[name](config, args, signal);
}

function serve(config) {
  const send = (message) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const record = (entry) =>
    appendFileSync(
      config.log,
      `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`,
      {
        mode: 0o600,
      },
    );
  // The client ends the session by closing stdin or with a signal. Its containers must end too.
  const session = new AbortController();
  const end = () => session.abort();
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, end);
  const input = createInterface({ input: process.stdin });
  input.on('close', end);
  session.signal.addEventListener('abort', () => process.stdin.destroy());
  input.on('line', async (raw) => {
    if (!raw.trim()) return;
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return send({ id: null, error: { code: -32700, message: 'Invalid JSON' } });
    }
    const { id, method, params } = message;
    if (id === undefined) return;
    if (method === 'initialize')
      return send({
        id,
        result: {
          protocolVersion: params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'swarm-workspace', version: '1.0.0' },
        },
      });
    if (method === 'ping') return send({ id, result: {} });
    if (method === 'tools/list') {
      // The supervisor treats a session without this record as one that had no tools.
      record({ ready: true });
      return send({ id, result: { tools: toolsFor(config) } });
    }
    if (method !== 'tools/call')
      return send({ id, error: { code: -32601, message: 'Method not found' } });
    const { name, arguments: args } = params ?? {};
    let output;
    let isError = false;
    try {
      output = await call(config, name, args, session.signal);
    } catch (error) {
      isError = true;
      output = error.status === undefined ? error.message : 'Git could not complete the request';
    }
    record({ tool: String(name).slice(0, 40), path: args?.path, check: args?.check, ok: !isError });
    send({ id, result: { content: [{ type: 'text', text: output }], isError } });
  });
}
if (import.meta.main) serve(JSON.parse(readFileSync(process.argv[2], 'utf8')));
