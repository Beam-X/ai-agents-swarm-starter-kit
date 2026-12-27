import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { project } from '../agents/config.mjs';
import { subscription } from '../tools/swarm/clients.mjs';
import { measurement, metered, records, totals, usageLine } from '../tools/swarm/usage.mjs';
import { usageReport } from '../tools/swarm/usage-report.mjs';

const model = 'example-codex';
const opus = 'example-claude';
// Fixture rates only. The distributed settings have no model prices.
project.prices[model] = {
  input: 2000,
  read: 100,
  write: 2500,
  hour: 0,
  output: 10000,
  maxInput: 272000,
};
project.prices[opus] = { input: 4000, read: 200, write: 5000, hour: 8000, output: 20000 };
const raw = { input_tokens: 1000, output_tokens: 100 };
const codex = { ...raw, cached_input_tokens: 600, reasoning_output_tokens: 20 };
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'swarm-usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return {
    dir,
    id: 'DEMO-01',
    issue: 6,
    base: 'a'.repeat(40),
    phase: 'audit',
    client: 'codex',
    model,
    mode: 'subscription',
  };
}

test('token counts include each cached and reasoning token once with frozen pricing', () => {
  const c = measurement('codex', model, codex);
  assert.deepEqual(c.tokens, { input: 1000, output: 100, cacheRead: 600, cacheWrite: 0 });
  assert.equal(c.estimatedNanoUsd, 1860000);
  assert.equal(
    measurement('codex', model, {
      ...raw,
      input_tokens_details: { cached_tokens: 600, cache_write_tokens: 100 },
    }).estimatedNanoUsd,
    1910000,
  );
  const a = measurement('claude', opus, {
    input_tokens: 100,
    output_tokens: 50,
    cache_read_input_tokens: 400,
    cache_creation_input_tokens: 100,
    cache_creation: { ephemeral_1h_input_tokens: 20 },
  });
  assert.deepEqual(a.tokens, { input: 600, output: 50, cacheRead: 400, cacheWrite: 100 });
  assert.equal(a.estimatedNanoUsd, 2040000);
  assert.equal(measurement('claude', opus, raw, 0.015).estimatedNanoUsd, 15000000);
  assert.equal(measurement('claude', opus, raw, 0).estimatedNanoUsd, 6000000);
  assert.equal(measurement('codex', 'unknown', raw).estimatedNanoUsd, null);
  assert.equal(
    measurement('codex', model, { ...raw, input_tokens: 275000 }).estimatedNanoUsd,
    null,
  );
  for (const usage of [
    undefined,
    {},
    { ...raw, input_tokens: -1 },
    { ...raw, cached_input_tokens: 1001 },
    { ...raw, output_tokens: 0.1 },
  ]) {
    const row = measurement('codex', model, usage);
    assert.equal(row.tokens, null);
    assert.equal(row.estimatedNanoUsd, null);
  }
  assert.equal(totals([]).estimatedUsd, null);
});

test('each attempt persists across errors and revisions without storing prompts or responses', async (t) => {
  const scope = fixture(t);
  const { dir } = scope;
  assert.equal(usageReport(dir, scope.id).summary.totalTokens, null);
  await metered(scope, async (report) => {
    assert.equal(records(dir)[0].status, 'pending');
    report(codex);
    return 'PRIVATE REPLY';
  });
  await assert.rejects(
    metered(scope, async () => {
      throw Object.assign(Error('PRIVATE DIAGNOSTIC'), { code: 'LIMIT' });
    }),
  );
  await metered({ ...scope, base: 'b'.repeat(40) }, async (report) => report(raw));
  const other = { ...scope, id: 'NEXT-02', issue: 8 };
  await metered(other, async () => {});
  const first = usageReport(dir, scope.id);
  assert.deepEqual(first, usageReport(dir, scope.id));
  assert.equal(first.summary.calls, 3);
  assert.equal(first.summary.failedOrPending, 1);
  assert.equal(first.summary.withTokens, 2);
  assert.equal(first.summary.withEstimate, 2);
  assert.equal(first.summary.estimatedUsd, 0.00486);
  assert.equal(first.summary.billedUsd, null);
  assert.equal(first.summary.totalTokens, 2200);
  assert.equal(new Set(first.attempts.map((r) => r.attempt)).size, 3);
  assert.equal(usageReport(dir).tasks.length, 2);
  assert.match(usageLine(dir, scope), /2\/3 calls/);
  assert.match(usageLine(dir, other), /Estimate unavailable/);
  assert.doesNotMatch(JSON.stringify(records(dir)), /PRIVATE/);
  const path = join(dir, 'usage', scope.id, `${first.attempts[0].attempt}.json`);
  assert.equal(statSync(path).mode & 0o077, 0);
});

test('monthly subscription shares reconcile to the cent per provider and exclude direct API usage', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 1, 1) });
  const a = fixture(t);
  const b = { ...a, id: 'NEXT-02', issue: 8 };
  const claude = { ...a, client: 'claude', model: opus };
  const invoke = async (report) => report(raw);
  await Promise.all([
    metered(a, invoke),
    metered(b, invoke),
    metered({ ...b, mode: 'api' }, invoke),
    metered(claude, invoke),
  ]);
  const options = { month: '2026-02', 'codex-usd': '10.01', 'claude-usd': '9.99' };
  const report = usageReport(a.dir, undefined, options);
  assert.deepEqual(
    report.tasks.map((t) => t.allocatedSubscriptionUsd),
    [{ claude: 9.99, codex: 5.01 }, { codex: 5 }],
  );
  assert.equal(usageReport(a.dir, b.id, options).tasks[0].allocatedSubscriptionUsd.codex, 5);
  assert.equal(usageReport(a.dir, undefined, { month: '2026-03' }).tasks.length, 0);
  assert.throws(() => usageReport(a.dir, undefined, { 'codex-usd': '10' }), /month/);
  assert.throws(
    () => usageReport(a.dir, undefined, { month: '2026-02', 'codex-usd': '-3' }),
    /USD/,
  );
  await metered(b, async () => {});
  assert.throws(() => usageReport(a.dir, a.id, options), /priced/);
  assert.doesNotMatch(usageLine(a.dir, a), /5\.01|9\.99/);
});

test('CLI adapters meter signed-in tasks but exclude login probes. Quota failure keeps partial usage.', async (t) => {
  const scope = fixture(t);
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
  });
  // No real provider executables are reachable in this fixture.
  process.env.PATH = scope.dir;
  const stub = (tool, body) =>
    writeFileSync(join(scope.dir, tool), `#!/bin/sh\n${body}`, { mode: 0o700 });
  stub(
    'claude',
    `if [ "$1" = auth ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit; fi
echo '{"subtype":"success","result":"PRIVATE","usage":{"input_tokens":10,"output_tokens":5},"total_cost_usd":0.001}'`,
  );
  stub(
    'codex',
    `if [ "$1" = login ]; then echo 'Logged in using ChatGPT'; exit; fi
echo '{"type":"turn.failed","usage":{"input_tokens":10,"output_tokens":4},"message":"usage limit"}'
exit 1`,
  );
  await subscription('claude');
  await subscription('codex');
  assert.equal(records(scope.dir).length, 0);
  assert.equal(
    await subscription('claude', opus, 'PRIVATE', undefined, { ...scope, phase: 'discover' }),
    'PRIVATE',
  );
  await assert.rejects(subscription('codex', model, 'PRIVATE', undefined, scope), {
    code: 'LIMIT',
  });
  const rows = records(scope.dir);
  assert.equal(rows.length, 2);
  assert.equal(rows.find((r) => r.client === 'claude').basis, 'claude-cli');
  assert.equal(rows.find((r) => r.client === 'codex').status, 'LIMIT');
  assert.equal(totals(rows).totalTokens, 29);
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE/);
});
