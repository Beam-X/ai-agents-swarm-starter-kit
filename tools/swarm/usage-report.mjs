import { records, totals } from './usage.mjs';

const key = (row) => `${row.id}#${row.issue}`;
const dollars = (cents) => Number(cents) / 100;

// Split only the operator's project share for a month. Allocate whole cents by largest
// remainder so the per-task amounts add up even when several weights are identical.
function allocate(client, amount, tasks, entries) {
  if (!/^(0|[1-9]\d{0,7})(\.\d{1,2})?$/.test(amount))
    throw Error('Use USD amounts with at most two decimal places');
  const cents = BigInt(Math.round(Number(amount) * 100));
  const eligible = entries.filter((r) => r.client === client && r.mode === 'subscription');
  if (
    !eligible.length ||
    eligible.some((r) => !Number.isSafeInteger(r.estimatedNanoUsd) || r.estimatedNanoUsd <= 0)
  )
    throw Error(
      `Cannot allocate ${client} costs without a complete month of priced subscription calls in this clone`,
    );
  const weights = new Map();
  for (const row of eligible)
    weights.set(key(row), (weights.get(key(row)) ?? 0n) + BigInt(row.estimatedNanoUsd));
  const denominator = [...weights.values()].reduce((a, b) => a + b, 0n);
  const shares = tasks
    .filter((t) => weights.has(key(t)))
    .map((task) => {
      const value = cents * weights.get(key(task));
      return { task, paid: value / denominator, remainder: value % denominator };
    })
    .sort((a, b) => Number(b.remainder - a.remainder));
  let remaining = cents - shares.reduce((sum, s) => sum + s.paid, 0n);
  for (const share of shares) {
    share.task.allocatedSubscriptionUsd ??= {};
    share.task.allocatedSubscriptionUsd[client] = dollars(
      share.paid + (remaining-- > 0n ? 1n : 0n),
    );
  }
}

export function usageReport(dir, id, options = {}) {
  const { month } = options;
  if (month !== undefined && !/^\d{4}-(0[1-9]|1[012])$/.test(month))
    throw Error('Use --month YYYY-MM (UTC)');
  const entries = records(dir).filter((row) => !month || row.startedAt.startsWith(`${month}-`));
  const groups = Map.groupBy(entries, key);
  const tasks = [...groups.keys()].sort().map((name) => {
    const group = groups.get(name);
    const task = group[0];
    const byModel = Object.fromEntries(
      [...Map.groupBy(group, (r) => `${r.mode}/${r.model}`)].map(([model, rows]) => [
        model,
        totals(rows),
      ]),
    );
    return { id: task.id, issue: task.issue, ...totals(group), byModel };
  });
  for (const client of ['claude', 'codex']) {
    const amount = options[`${client}-usd`];
    if (amount === undefined) continue;
    if (!month) throw Error('Use --month with a project share of monthly subscription costs');
    allocate(client, amount, tasks, entries);
  }
  const selected = id ? entries.filter((row) => row.id === id) : entries;
  const report = {
    monthUtc: month ?? null,
    summary: totals(selected),
    tasks: tasks.filter((t) => !id || t.id === id),
  };
  if (!selected.length)
    report.note =
      'No metered calls found in this clone for the selection. Earlier costs are unknown.';
  if (id)
    report.attempts = selected.map(({ estimatedNanoUsd, ...rest }) => ({
      ...rest,
      estimatedUsd: estimatedNanoUsd === null ? null : estimatedNanoUsd / 1e9,
    }));
  return report;
}
