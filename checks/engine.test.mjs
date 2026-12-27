import assert from 'node:assert/strict';
import test from 'node:test';
import { createJob, step } from '../tools/swarm/engine.mjs';
import { discovery } from '../tools/rehearsal.mjs';
import { example, sample } from '../tools/init.mjs';
import { approval, validateApproval } from '../agents/discovery.mjs';

const task = { ...example, writer: 'codex' };
const packet = {
  base: 'example',
  task,
  sources: task.automation.required.map((path, i) => ({
    id: i + 1,
    required: true,
    repo: 'example/words',
    revision: String(i),
    path,
    lines: sample(path.split('/').pop())
      .split('\n')
      .map((line, i) => [i + 1, line]),
  })),
};
const proof = discovery(packet);
const { proposal, review } = proof;
const pass = {
  decision: 'approve',
  reason: 'The counter handles mixed whitespace and empty strings.',
};

test('both sessions must cite real evidence and agree on the task and negative example', () => {
  const ready = approval(packet, proposal, review);
  assert.throws(() => approval(packet, { ...proposal, issue: 121 }, review), /scope changed/);
  assert.throws(
    () => approval(packet, { ...proposal, success: proposal.failure }, review),
    /counterexample/,
  );
  assert.throws(
    () => approval(packet, { ...proposal, verification: 'Run all of the new checks.' }, review),
    /test path/,
  );
  assert.throws(
    () => approval(packet, proposal, { ...review, citations: review.citations.slice(1) }),
    /every required/,
  );
  const fake = structuredClone(proposal);
  fake.observations[0].quote = 'not present in the source';
  assert.throws(() => approval(packet, fake, review), /exact substring/);
  assert.equal(validateApproval({ ...packet, base: 'new' }, ready).receipt, ready.receipt);
  assert.throws(() => validateApproval({ ...packet, note: 'new evidence' }, ready), /expired/);
});
function harness(replies) {
  const calls = [];
  return {
    calls,
    ask({ client }, prompt) {
      calls.push(client);
      if (prompt.startsWith('Implement')) {
        assert.ok(prompt.includes(proposal.success));
        // Rules, the playbook and the required result must reach the automated writer.
        assert.match(prompt, /## Limits[\s\S]*# Check the change[\s\S]*Cover mixed whitespace/);
      }
      const next = replies.shift();
      if (next instanceof Error) throw next;
      return typeof next === 'string' ? next : JSON.stringify(next);
    },
    context: () => ({ context: proof, diff: 'diff --git' }),
    assign: () => ({ task }),
    collect: () => ({ [task.scope[0]]: `attempt ${calls.length}` }),
    verify: async () => ({ ok: true }),
    commit: () => 'commit',
  };
}
test('fresh cross-provider discovery, handoff, review and verified commit', async () => {
  const io = harness([proposal, review, 'first', pass, '{"summary":"second"}', pass]);
  let n = 0;
  io.verify = async () => ({ ok: ++n === 2, message: 'missing check' });
  const j = createJob(packet);
  for (let i = 0; i < 10; i++) await step(j, packet, io);
  assert.equal(j.phase, 'ready');
  assert.equal(j.codeAttempts, 2);
  assert.equal(j.commit, 'commit');
  assert.deepEqual(io.calls, ['claude', 'codex', 'codex', 'claude', 'codex', 'claude']);
});
test('a disputed business fact blocks implementation', async () => {
  const j = createJob(packet);
  const io = harness([
    proposal,
    { ...review, decision: 'block', concerns: ['Two effective rules conflict'] },
  ]);
  await step(j, packet, io);
  await step(j, packet, io);
  assert.equal(j.phase, 'blocked');
  assert.ok(!j.lease && !j.proof);
});
test('evidence changes invalidate work and a resumed session cannot reset the repair budget', async () => {
  let j = createJob(packet);
  const io = harness([
    proposal,
    { ...review, decision: 'revise', concerns: ['Wrong claims'] },
    'bad',
    'bad',
  ]);
  await assert.rejects(step(j, { ...packet, base: 'new' }, io), /Stale/);
  for (let i = 0; i < 4; i++) {
    await step(j, packet, io);
    j = JSON.parse(JSON.stringify(j));
  }
  assert.equal(j.phase, 'blocked');
  assert.equal(j.discoveryAttempts, 3);
  assert.equal(j.lease, undefined);
});
test('quota stops at the last checkpoint and code substitution after review fails', async () => {
  const j = createJob(packet);
  const io = harness([proposal, new Error('quota'), review, 'ok', pass]);
  await step(j, packet, io);
  await assert.rejects(step(j, packet, io), /quota/);
  assert.equal(j.phase, 'audit');
  for (let i = 0; i < 4; i++) await step(j, packet, io);
  assert.equal(j.phase, 'verify');
  j.files = { [task.scope[0]]: 'another file' };
  await assert.rejects(step(j, packet, io), /changed/);
});
test('a writer that changes nothing spends an attempt, and a real blocker stops the task', async () => {
  const io = harness([proposal, review, 'done', '{"blocked":"Missing punctuation rule"}']);
  io.collect = () => ({});
  const j = createJob(packet);
  for (let i = 0; i < 4; i++) await step(j, packet, io);
  assert.equal(j.phase, 'write');
  assert.match(j.feedback, /No file changed/);
  await step(j, packet, io);
  assert.equal(j.phase, 'blocked');
  assert.equal(j.problem, 'Missing punctuation rule');
});
