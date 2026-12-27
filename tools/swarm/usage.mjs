import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { read, save } from './evidence.mjs';

import { project } from '../../agents/config.mjs';

// Prices are optional, in nanodollars per token. Save the basis with each attempt.
const prices = project.prices;
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const field = (value) => (value === undefined ? 0 : value);

export function measurement(client, model, usage, claudeEstimate) {
  const meter = { tokens: null, estimatedNanoUsd: null, basis: null };
  if (
    client === 'claude' &&
    Number.isFinite(claudeEstimate) &&
    claudeEstimate > 0 &&
    count(Math.round(claudeEstimate * 1e9))
  ) {
    meter.estimatedNanoUsd = Math.round(claudeEstimate * 1e9);
    meter.basis = 'claude-cli';
  }
  if (!usage) return meter;
  const claude = client === 'claude';
  const details = usage.input_tokens_details;
  const read = field(
    claude ? usage.cache_read_input_tokens : (usage.cached_input_tokens ?? details?.cached_tokens),
  );
  const write = field(
    claude
      ? usage.cache_creation_input_tokens
      : (usage.cache_write_tokens ?? details?.cache_write_tokens),
  );
  const hour = claude ? field(usage.cache_creation?.ephemeral_1h_input_tokens) : 0;
  const { input_tokens: raw, output_tokens: output } = usage;
  if (![raw, output, read, write, hour].every(count) || hour > write) return meter;
  // Claude reports disjoint input categories. Codex includes cache hits in the input total.
  // Reasoning tokens are already part of output.
  const input = claude ? raw + read + write : raw;
  const uncached = input - read - write;
  if (!count(uncached) || !count(input + output)) return meter;
  meter.tokens = { input, output, cacheRead: read, cacheWrite: write };
  const rate = Object.hasOwn(prices, model) && prices[model];
  if (!rate || meter.basis || input + output === 0 || (rate.maxInput && input > rate.maxInput))
    return meter;
  const cost =
    uncached * rate.input +
    read * rate.read +
    (write - hour) * rate.write +
    hour * (rate.hour ?? 0) +
    output * rate.output;
  if (count(cost)) {
    meter.estimatedNanoUsd = cost;
    meter.basis = 'project-rates';
  }
  return meter;
}

// One atomic private file per invocation. A terminated process leaves a visible pending record.
// Never store a prompt, response text, CLI diagnostic, account ID or arbitrary error string.
export async function metered(scope, invoke) {
  if (!scope) return invoke(() => {}); // unassigned exercises
  const { dir, id, issue, base, phase, model, client, mode } = scope;
  if (
    !/^[A-Z]+-\d+$/.test(id) ||
    !Number.isSafeInteger(issue) ||
    !/^[a-f0-9]{40}$/.test(base) ||
    !['discover', 'audit', 'write', 'review'].includes(phase) ||
    !['claude', 'codex'].includes(client) ||
    !['subscription', 'api'].includes(mode) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(model)
  )
    throw Error('Invalid usage attribution');
  const attempt = randomUUID();
  const file = join(dir, 'usage', id, `${attempt}.json`);
  const record = {
    id,
    issue,
    base,
    phase,
    model,
    client,
    mode,
    attempt,
    startedAt: new Date().toISOString(),
    status: 'pending',
    ...measurement(client, model),
  };
  save(file, record);
  try {
    const response = await invoke((usage, estimate) => {
      Object.assign(record, measurement(client, model, usage, estimate));
    });
    record.status = 'returned';
    return response;
  } catch (error) {
    record.status = ['LIMIT', 'AUTH', 'STOP', 'TIMEOUT', 'SIZE', 'SETUP', 'CLIENT'].includes(
      error?.code,
    )
      ? error.code
      : 'failed';
    throw error;
  } finally {
    record.finishedAt = new Date().toISOString();
    save(file, record);
  }
}

export function records(dir) {
  const root = join(dir, 'usage');
  if (!existsSync(root)) return [];
  const all = [];
  for (const name of readdirSync(root).filter((part) => /^[A-Z]+-\d+$/.test(part))) {
    const folder = join(root, name);
    for (const file of readdirSync(folder).filter((part) => /^[a-f0-9-]+\.json$/.test(part))) {
      const row = read(join(folder, file));
      if (row?.id !== name || file !== `${row.attempt}.json`)
        throw Error('Mismatched usage record');
      all.push(row);
    }
  }
  return all.sort(
    (a, b) => a.startedAt.localeCompare(b.startedAt) || a.attempt.localeCompare(b.attempt),
  );
}

export function totals(rows) {
  const measured = rows.filter(
    (r) =>
      r.tokens &&
      ['input', 'output', 'cacheRead', 'cacheWrite'].every((key) => count(r.tokens[key])),
  );
  const priced = rows.filter((r) => count(r.estimatedNanoUsd));
  const sum = (key) => (measured.length ? measured.reduce((n, r) => n + r.tokens[key], 0) : null);
  const input = sum('input'),
    output = sum('output');
  return {
    calls: rows.length,
    failedOrPending: rows.filter((r) => r.status !== 'returned').length,
    withTokens: measured.length,
    input,
    output,
    totalTokens: measured.length ? input + output : null,
    cacheRead: sum('cacheRead'),
    cacheWrite: sum('cacheWrite'),
    withEstimate: priced.length,
    estimatedUsd: priced.length ? priced.reduce((n, r) => n + r.estimatedNanoUsd, 0) / 1e9 : null,
    billedUsd: null,
  };
}

export function taskRows(dir, task) {
  return records(dir).filter((r) => r.id === task.id && r.issue === task.issue);
}

export function usageLine(dir, task) {
  const t = totals(taskRows(dir, task));
  if (!t.calls) return 'Model usage unavailable. No metered calls in this clone.';
  const tokens =
    t.totalTokens === null
      ? 'Token counts unavailable'
      : `${t.input} input + ${t.output} output = ${t.totalTokens} tokens (${t.withTokens}/${t.calls} calls)`;
  const estimate =
    t.estimatedUsd === null
      ? 'Estimate unavailable'
      : `Estimated API equivalent USD ${t.estimatedUsd.toFixed(6)} (${t.withEstimate}/${t.calls} calls)`;
  return `Local model usage across task revisions. ${tokens}. ${estimate}. ${t.failedOrPending} failed or pending. Actual charges unknown.`;
}
