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
        assert.match(prompt, /inside each named test.*beforeEach/);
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
  const io = harness([proposal, review, { summary: 'first' }, pass, '{"summary":"second"}', pass]);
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
    { ...proposal, issue: 99 },
    { ...proposal, issue: 99 },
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
  const io = harness([proposal, new Error('quota'), review, { summary: 'ok' }, pass]);
  await step(j, packet, io);
  await assert.rejects(step(j, packet, io), /quota/);
  assert.equal(j.phase, 'audit');
  for (let i = 0; i < 4; i++) await step(j, packet, io);
  assert.equal(j.phase, 'verify');
  j.files = { [task.scope[0]]: 'another file' };
  await assert.rejects(step(j, packet, io), /changed/);
});
test('a writer that changes nothing spends an attempt, and a real blocker stops the task', async () => {
  const io = harness([proposal, review, { summary: 'done' }, '{"blocked":"Missing punctuation rule"}']);
  io.collect = () => ({});
  const j = createJob(packet);
  for (let i = 0; i < 4; i++) await step(j, packet, io);
  assert.equal(j.phase, 'write');
  assert.match(j.feedback, /No file changed/);
  await step(j, packet, io);
  assert.equal(j.phase, 'blocked');
  assert.equal(j.problem, 'Missing punctuation rule');
});

test('a short preface or fence around a single object works in all phases', async () => {
  const wrap = (value) => 'Result:\n```json\n' + JSON.stringify(value) + '\n```';
  const j = createJob(packet);
  const io = harness([proposal, review, { summary: 'Wrote the {counter}.' }, pass].map(wrap));
  for (let i = 0; i < 7; i++) await step(j, packet, io);
  assert.equal(j.phase, 'ready');
  assert.deepEqual([j.discoveryAttempts, j.codeAttempts], [1, 1]);
  const blocked = createJob(packet);
  const second = harness([proposal, review, wrap({ blocked: 'A real gap' })]);
  for (let i = 0; i < 4; i++) await step(blocked, packet, second);
  assert.equal(blocked.phase, 'blocked');
  assert.equal(blocked.problem, 'A real gap');
});

test('bad or ambiguous JSON retries the responsible agent without spending repairs', async () => {
  const duplicate = JSON.stringify(pass) + '\n' + JSON.stringify(pass);
  const io = harness([
    'no JSON', proposal, '{', { ...review, citations: [] }, review,
    { summary: 'Written' }, duplicate, [pass], pass,
  ]);
  let j = createJob(packet);
  for (const phase of ['discover', 'audit', 'audit', 'audit', 'discovered', 'write',
    'review', 'review', 'review', 'verify']) {
    await step(j, packet, io);
    j = JSON.parse(JSON.stringify(j));
    assert.equal(j.phase, phase);
  }
  assert.deepEqual([j.discoveryAttempts, j.codeAttempts], [1, 1]);
  assert.deepEqual(io.calls, ['claude', 'claude', 'codex', 'codex', 'codex',
    'codex', 'claude', 'claude', 'claude']);
});

test('malformed reviews have their own bounded counter across restarts', async () => {
  const io = harness([proposal, review, { summary: 'Done' }, '{}', 'bad', 'bad']);
  let j = createJob(packet);
  for (let i = 0; i < 7; i++) {
    await step(j, packet, io);
    j = JSON.parse(JSON.stringify(j));
  }
  assert.equal(j.phase, 'blocked');
  assert.match(j.problem, /review.*format/i);
  assert.equal(j.codeAttempts, 1);
});

test('a second JSON value cannot accompany an approval', async () => {
  const io = harness([proposal, review, 'Done', '[]\n' + JSON.stringify(pass), pass]);
  const j = createJob(packet);
  for (let i = 0; i < 5; i++) await step(j, packet, io);
  assert.equal(j.phase, 'review');
  await step(j, packet, io);
  assert.equal(j.phase, 'verify');
  assert.equal(j.codeAttempts, 1);
});

test('a substantive revision still spends the next writing attempt', async () => {
  const io = harness([proposal, review, { summary: 'Done' }, { ...pass, decision: 'revise' },
    { summary: 'Revised' }, pass]);
  const j = createJob(packet);
  for (let i = 0; i < 6; i++) await step(j, packet, io);
  assert.equal(j.phase, 'review');
  assert.equal(j.codeAttempts, 2);
});

test('the handoff bounds serialized findings before sending them to the next agent', () => {
  const many = Array.from({ length: 10 }, () => ({
    ...review.citations[0], finding: 'e'.repeat(1500),
  }));
  assert.throws(() => approval(packet, {
    ...proposal, observations: [...proposal.observations, ...many],
  }, review), /shorten/i);
  assert.throws(() => approval(packet, proposal, {
    ...review, citations: [...review.citations, ...many],
  }), /shorten/i);
});

test('writer notes never trigger another writing session and explicit blockers still stop', async () => {
  for (const note of [
    'I changed the splitter and tested tabs.',
    'Splits on [\\t\\n ].\n{"summary":"Done"}',
    '',
  ]) {
    const io = harness([proposal, review, note, pass]);
    const j = createJob(packet);
    for (let i = 0; i < 7; i++) await step(j, packet, io);
    assert.equal(j.phase, 'ready');
    assert.equal(j.codeAttempts, 1);
    assert.deepEqual(io.calls, ['claude', 'codex', 'codex', 'claude']);
  }
  for (const preface of ['Missing [rule].', 'Check /[a-z]{3}/.']) {
    const io = harness([proposal, review, preface + '\n{"blocked":"Confirm input format"}']);
    const j = createJob(packet);
    for (let i = 0; i < 4; i++) await step(j, packet, io);
    assert.equal(j.problem, 'Confirm input format');
  }
});

test('each decision prompt states its limit and oversize review feedback tells the agent what to shorten', async () => {
  const io = harness([proposal, review, 'Done', { ...pass, reason: 'x'.repeat(4001) }, pass]);
  const prompts = [];
  const ask = io.ask;
  io.ask = (route, prompt) => {
    prompts.push(prompt);
    return ask(route, prompt);
  };
  const j = createJob(packet);
  for (let i = 0; i < 6; i++) await step(j, packet, io);
  assert.equal(j.phase, 'verify');
  assert.match(prompts[0], /9000 characters/);
  assert.match(prompts[1], /7000 characters/);
  assert.match(prompts[3], /4000 characters/);
  assert.match(prompts[4].split('\n')[0], /4000 characters/);
  assert.equal(j.codeAttempts, 1);
});
