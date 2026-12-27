import { validateApproval } from '../../agents/discovery.mjs';
import { evidence } from './evidence.mjs';

// Hard allow-list. Paths and credentials never come from the model.
export function context(lease, task, proof) {
  if (!proof || proof.receipt !== lease.discovery) throw Error('Discovery review required');
  if (!task.automation || JSON.stringify(lease.scope) !== JSON.stringify(task.scope))
    throw Error('This task has no automation settings or its scope changed');
  const packet = evidence(lease.path, lease.base, task);
  validateApproval(packet, proof);
  const files = packet.sources.map((s) => s.path);
  const prompt = JSON.stringify({
    objective: task.objective,
    reviewedAssignment: proof.proposal,
    independentChallenge: proof.review.challenge,
    independentCitations: proof.review.citations,
    scope: task.scope,
    evidence: task.evidence,
    sources: packet.sources,
  });
  if (prompt.length > 50000) throw Error('Input exceeds context limit');
  return { files, prompt };
}
