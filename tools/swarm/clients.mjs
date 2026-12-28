import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { metered } from './usage.mjs';

export function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

// No shell interpolation. In particular neither provider output nor issue text becomes argv.
export function run(
  command,
  args,
  { cwd, env, input = '', signal, timeout = 300_000, limit = 1_000_000 } = {},
) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, detached: true, stdio: 'pipe' });
    let problem, kill;
    const terminate = (err) => {
      if (problem) return;
      problem = err;
      function send(name) {
        if (child.pid)
          try {
            process.kill(-child.pid, name);
          } catch {
            /* already stopped */
          }
      }
      send('SIGTERM');
      kill = setTimeout(() => send('SIGKILL'), 1500);
    };
    const cancel = () => terminate(failure('STOP', 'Stopped by operator'));
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => terminate(failure('TIMEOUT', `${command} timed out`)), timeout);
    const out = [],
      err = [];
    let size = 0;
    for (const [stream, list] of [
      [child.stdout, out],
      [child.stderr, err],
    ])
      stream.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) terminate(failure('SIZE', `${command} output exceeded limit`));
        else list.push(chunk);
      });
    child.on('error', () => {
      problem = failure('SETUP', `Cannot launch ${command}`);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      clearTimeout(kill);
      signal?.removeEventListener('abort', cancel);
      if (problem) reject(problem);
      else
        resolve({ code, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString() });
    });
    child.stdin.on('error', () => {
      /* exit code and response validation handle early exit */
    });
    child.stdin.end(input);
  });
}

// Never pass through provider keys, CI or Git credentials, project hooks or custom endpoints.
export function clientEnv(env) {
  return Object.fromEntries(
    [
      'HOME',
      'USER',
      'PATH',
      'LOGNAME',
      'LANG',
      'CODEX_HOME',
      'CLAUDE_CONFIG_DIR',
      'XDG_RUNTIME_DIR',
      'DBUS_SESSION_BUS_ADDRESS',
    ]
      .filter((k) => env[k])
      .map((k) => [k, env[k]]),
  );
}

// Claude Code reserves the MCP server name "workspace" and drops it without failing.
export const toolServer = 'swarmkit';
const toolTime = 900;

export function clientArgs(client, model, workspace) {
  const server = workspace && {
    command: process.execPath,
    args: [fileURLToPath(new URL('./workspace.mjs', import.meta.url)), workspace.file],
  };
  if (client === 'claude')
    return [
      '-p',
      ...(model === 'default' ? [] : ['--model', model]),
      '--output-format',
      'json',
      '--no-session-persistence',
      '--tools',
      '',
      '--permission-mode',
      'dontAsk',
      '--disable-slash-commands',
      '--strict-mcp-config',
      '--mcp-config',
      JSON.stringify({
        mcpServers: server
          ? { [toolServer]: { type: 'stdio', ...server, timeout: toolTime * 1000 } }
          : {},
      }),
      ...(server ? ['--allowedTools', `mcp__${toolServer}__*`] : []),
      '--setting-sources',
      '',
      '--settings',
      '{"disableAllHooks":true}',
    ];
  if (client !== 'codex') throw Error('Unknown client');
  return [
    'exec',
    '--json',
    ...(model === 'default' ? [] : ['--model', model]),
    '--ephemeral',
    '--ignore-user-config',
    '--skip-git-repo-check',
    '--sandbox',
    'read-only',
    '--disable',
    'shell_tool',
    '--disable',
    'hooks',
    '--disable',
    'plugins',
    '--disable',
    'apps',
    '--disable',
    'goals',
    '-c',
    'agents.enabled=false',
    '-c',
    'approval_policy="never"',
    '-c',
    'web_search="disabled"',
    ...(server
      ? [
          '-c',
          `mcp_servers.${toolServer}={command=${JSON.stringify(server.command)},args=${JSON.stringify(server.args)},tool_timeout_sec=${toolTime},required=true,default_tools_approval_mode="approve"}`,
        ]
      : []),
    '-',
  ];
}

export function assertLogin(client, result) {
  let ok = false;
  if (result.code === 0) {
    if (client === 'claude') {
      let info;
      try {
        info = JSON.parse(result.out);
      } catch {}
      ok = info?.loggedIn === true && info.authMethod === 'claude.ai';
    } else ok = /logged in (using|with) chatgpt\b/i.test(result.out + result.err);
  }
  if (!ok)
    throw failure(
      'AUTH',
      `${client} requires subscription sign-in. Check ${client === 'claude' ? 'claude auth status --text' : 'codex login status'}.`,
    );
}
export function answer(client, result, report = () => {}, { allowEmpty = false } = {}) {
  let output,
    failed = result.code !== 0;
  const diagnostics = [result.err];
  try {
    if (client === 'claude') {
      const data = JSON.parse(result.out);
      report(data.usage, data.total_cost_usd);
      if (data.is_error === true || data.subtype !== 'success') {
        failed = true;
        diagnostics.push(data.result, data.error?.message, data.error, data.subtype);
      }
      output = data.result;
    } else {
      // Only a single turn can own the final response and its usage. Never search
      // model text or token counts for quota/authentication errors.
      const lines = result.out.split(/\r?\n/).filter((line) => line.trim());
      let terminal,
        started = false;
      for (const line of lines) {
        const event = JSON.parse(line);
        if (terminal && /^(turn|item)\./.test(event.type))
          throw Error('Unexpected event after turn');
        if (event.type === 'turn.started') {
          if (started || output !== undefined) throw Error('More than one turn');
          started = true;
        }
        if (event.type === 'item.completed' && event.item?.type === 'agent_message')
          output = event.item.text;
        if (event.type === 'turn.failed' || event.type === 'error')
          diagnostics.push(event.message, event.error?.message, event.error?.code, event.error);
        if (event.type === 'turn.completed' || event.type === 'turn.failed') terminal = event;
      }
      if (terminal) report(terminal.usage);
      failed ||= terminal?.type !== 'turn.completed';
    }
  } catch {
    failed = true;
    if (typeof result.out === 'string' && !/^\s*[{[]/.test(result.out))
      diagnostics.push(result.out);
  }
  if (allowEmpty && !failed && diagnostics.length === 1 &&
      (output === undefined || (typeof output === 'string' && !output.trim()))) return '';
  if (failed || typeof output !== 'string' || !output.trim()) {
    const raw = diagnostics
      .filter((v) => typeof v === 'string' || typeof v === 'number')
      .join('\n');
    if (
      /usage limit|rate.limit|quota|out of credits|hit your limit|\b429\b|limit reached|resets at/i.test(
        raw,
      )
    )
      throw failure('LIMIT', `${client} allowance unavailable`);
    if (/not logged in|authentication|expired|\b401\b|sign in/i.test(raw))
      throw failure('AUTH', `Renew ${client} login`);
    throw failure(
      'CLIENT',
      `${client} did not complete successfully. Check the CLI and model access.`,
    );
  }
  return output.trim();
}

export async function subscription(client, model, input, signal, scope, workspace) {
  const cwd = mkdtempSync(join(tmpdir(), 'swarm-client-'));
  const opts = { cwd, env: clientEnv(process.env), signal };
  try {
    const status = client === 'claude' ? ['auth', 'status'] : ['login', 'status'];
    assertLogin(client, await run(client, status, { ...opts, timeout: 20_000 }));
    if (input === undefined) return;
    if (!scope) throw Error('Live requests need task attribution');
    return await metered({ ...scope, client, model, mode: 'subscription' }, async (report) => {
      // Tool sessions read, edit and wait for checks, and their event stream repeats tool output.
      const limits = workspace ? { timeout: 2_700_000, limit: 40_000_000 } : {};
      const args = clientArgs(client, model, workspace);
      const result = await run(client, args, { ...opts, ...limits, input });
      const text = answer(client, result, report, { allowEmpty: scope.phase === 'write' && !!workspace });
      if (workspace && !existsSync(workspace.log))
        throw failure('SETUP', `${client} ran without the workspace tools`);
      return text;
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
