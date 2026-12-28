import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  answer,
  assertLogin,
  clientArgs,
  clientEnv,
  run,
  subscription,
} from '../tools/swarm/clients.mjs';

test('subscription workers have no API, GitHub or production environment credentials', () => {
  assert.deepEqual(
    clientEnv({
      HOME: '/test',
      GH_TOKEN: 'x',
      OPENAI_API_KEY: 'x',
      ANTHROPIC_API_KEY: 'x',
      DATABASE_URL: 'x',
      ANTHROPIC_BASE_URL: 'x',
    }),
    { HOME: '/test' },
  );
  const args = clientArgs('claude', 'opus');
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.ok(!args.includes('--bare'));
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(clientArgs('codex', 'gpt').includes('read-only'));
  assert.ok(clientArgs('codex', 'gpt').includes('agents.enabled=false'));
  assert.ok(!clientArgs('codex', 'gpt').join().includes('mcp_servers'));
  assert.throws(() =>
    assertLogin('claude', { code: 0, out: '{"authMethod":"api_key","loggedIn":true}' }),
  );
  assert.throws(() =>
    assertLogin('codex', { code: 0, err: 'Logged in using an API key', out: '' }),
  );
  assertLogin('codex', { code: 0, out: '', err: 'Logged in using ChatGPT' });
  assertLogin('claude', { code: 0, out: '{"authMethod":"claude.ai","loggedIn":true}' });
});
test('decode both clients, pause on limits and never log raw provider errors', () => {
  const item = (text) =>
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } });
  const report = [];
  const usage = { input_tokens: 100, cached_input_tokens: 80, output_tokens: 12 };
  const out = [
    item('partial'),
    item(' PASS '),
    JSON.stringify({ type: 'turn.completed', usage }),
  ].join('\n');
  assert.ok(clientArgs('codex', 'gpt').includes('--json'));
  assert.equal(
    answer('codex', { code: 0, out }, (u) => report.push(u)),
    'PASS',
  );
  assert.deepEqual(report, [usage]);
  assert.throws(() => answer('codex', { code: 0, out: item('unfinished') }), { code: 'CLIENT' });
  assert.throws(
    () => answer('codex', { code: 0, out: `${item('fail')}\n{"type":"turn.failed"}` }),
    { code: 'CLIENT' },
  );
  assert.equal(answer('claude', { code: 0, out: '{"subtype":"success","result":"PASS"}' }), 'PASS');
  assert.throws(() => answer('codex', { code: 1, err: 'Usage limit reached' }), { code: 'LIMIT' });
  assert.throws(
    () => answer('claude', { code: 0, out: '{"is_error":true,"result":"rate limit"}' }),
    { code: 'LIMIT' },
  );
  assert.throws(
    () => answer('claude', { code: 0, out: 'invalid private text' }),
    (e) => !e.message.includes('private'),
  );
});
test('child transport treats prompts as data, limits output and terminates on timeout or stop', async () => {
  const text = '$(echo no shell) "test"';
  assert.equal(
    (await run(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { input: text }))
      .out,
    text,
  );
  await assert.rejects(run(process.execPath, ['-e', 'console.log("long")'], { limit: 2 }), {
    code: 'SIZE',
  });
  const wait = ['-e', 'setTimeout(()=>{},10000)'];
  await assert.rejects(run(process.execPath, wait, { timeout: 100 }), { code: 'TIMEOUT' });
  const controller = new AbortController();
  const stopped = run(process.execPath, wait, { signal: controller.signal });
  controller.abort();
  await assert.rejects(stopped, { code: 'STOP' });
});

test('error classification ignores token counts and model text. A second turn invalidates the response.', () => {
  const item = JSON.stringify({
    type: 'item.completed',
    item: { type: 'agent_message', text: 'usage limit 429 or 401' },
  });
  for (const count of [1429, 401]) {
    const failed = JSON.stringify({
      type: 'turn.failed',
      error: { message: 'unrelated' },
      usage: { input_tokens: count },
    });
    assert.throws(() => answer('codex', { code: 1, out: [item, failed].join('\n') }), {
      code: 'CLIENT',
    });
  }
  const done = JSON.stringify({
    type: 'turn.completed',
    usage: { input_tokens: 10, output_tokens: 1 },
  });
  for (const extra of [item, '{"type":"turn.started"}', done]) {
    const report = [];
    assert.throws(
      () =>
        answer('codex', { code: 0, out: [item, done, extra].join('\n') }, (u) => report.push(u)),
      { code: 'CLIENT' },
    );
    assert.deepEqual(report, []);
  }
  assert.throws(() => answer('codex', { code: 1, out: 'Usage limit reached' }), { code: 'LIMIT' });
  assert.throws(
    () =>
      answer('codex', { code: 1, out: '{"type":"turn.failed","error":{"message":"HTTP 401"}}' }),
    { code: 'AUTH' },
  );
});

test('a tool session adds only the workspace server, without a shell or prompts for approval', () => {
  const claude = clientArgs('claude', 'opus', { file: '/tmp/session.json' });
  const after = (flag) => claude[claude.indexOf(flag) + 1];
  assert.equal(after('--tools'), '');
  assert.equal(after('--allowedTools'), 'mcp__swarmkit__*');
  const { mcpServers } = JSON.parse(after('--mcp-config'));
  // Claude Code ignores a server named "workspace" without an error.
  assert.deepEqual(Object.keys(mcpServers), ['swarmkit']);
  assert.match(mcpServers.swarmkit.args[0], /\/tools\/swarm\/workspace\.mjs$/);
  assert.equal(mcpServers.swarmkit.args[1], '/tmp/session.json');

  const codex = clientArgs('codex', 'gpt', { file: '/tmp/session.json' });
  assert.ok(codex.includes('shell_tool') && codex.includes('approval_policy="never"'));
  const [server] = codex.filter((value) => value.startsWith('mcp_servers.'));
  assert.match(
    server,
    /^mcp_servers\.swarmkit=\{.*required=true,default_tools_approval_mode="approve"\}$/,
  );
});
test('only a successful writer with a workspace tool log can omit its summary', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'swarm-clients-'));
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
    rmSync(temp, { recursive: true, force: true });
  });
  writeFileSync(
    join(temp, 'claude'),
    `#!/bin/sh
if [ "$1" = auth ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit; fi
echo '{"subtype":"success","result":"done","usage":{"input_tokens":1,"output_tokens":1}}'
`,
    { mode: 0o700 },
  );
  process.env.PATH = `${temp}:${path}`;
  const scope = { dir: temp, id: 'DEMO-01', issue: 6, base: 'a'.repeat(40), phase: 'write' };
  const workspace = { file: join(temp, 'session.json'), log: join(temp, 'session.jsonl') };
  const ask = () => subscription('claude', 'example-claude', 'prompt', undefined, scope, workspace);
  await assert.rejects(ask(), { code: 'SETUP' });
  writeFileSync(workspace.log, '{"ready":true}\n');
  assert.equal(await ask(), 'done');
  for (const client of ['claude', 'codex']) {
    const claude = client === 'claude';
    const status = claude ? '{"loggedIn":true,"authMethod":"claude.ai"}' : 'Logged in using ChatGPT';
    const complete = claude ? '{"subtype":"success","result":"  "}' : '{"type":"turn.completed"}';
    const stub = (response) => writeFileSync(join(temp, client), `#!/bin/sh
if [ "$2" = status ]; then echo '${status}'; exit; fi
echo '${response}'
`, { mode: 0o700 });
    const request = (phase) => subscription(client, 'demo', 'prompt', undefined, { ...scope, phase }, workspace);
    stub(complete);
    assert.equal(await request('write'), '');
    await assert.rejects(request('review'), { code: 'CLIENT' });
    stub(claude ? '{"subtype":"error","result":"rate limit"}' :
      '{"type":"turn.failed","error":{"message":"rate limit"}}');
    await assert.rejects(request('write'), { code: 'LIMIT' });
  }
});
