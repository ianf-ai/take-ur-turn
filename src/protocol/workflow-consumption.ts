/** Shared, exact workflow fence for managed consumers. Never negotiates. */
import { createHash } from 'node:crypto';
import type { StateProperties, WorkflowSnapshot } from './workflow.js';
import { canonicalJson } from './canonical-json.js';

export const WORKFLOW_PROTOCOL_VERSION = 1;
export class WorkflowProtocolError extends Error {
  readonly code = 'WORKFLOW_PROTOCOL_MISMATCH';
  constructor(message: string) { super(`WORKFLOW_PROTOCOL_MISMATCH: ${message}`); }
}
export function assertWorkflowProtocol(value: { workflow_protocol_version?: unknown }, source = 'Hub'): void {
  if (value.workflow_protocol_version !== WORKFLOW_PROTOCOL_VERSION)
    throw new WorkflowProtocolError(`${source} has version ${String(value.workflow_protocol_version)}; required ${WORKFLOW_PROTOCOL_VERSION}`);
}
export interface WorkflowTaskView {
  workflow_snapshot?: WorkflowSnapshot;
  workflow_digest?: string;
  state_properties?: StateProperties;
  status?: string;
}
export function checkedWorkflow(task: WorkflowTaskView, expectedDigest?: string): WorkflowSnapshot {
  const snapshot = task.workflow_snapshot;
  if (!snapshot) throw new WorkflowProtocolError('task workflow_snapshot missing; freeze task metadata before resuming');
  assertWorkflowProtocol(snapshot, 'snapshot');
  const { digest, ...data } = snapshot;
  const actual = createHash('sha256').update(canonicalJson(data)).digest('hex');
  if (!digest || actual !== digest || task.workflow_digest !== digest || (expectedDigest !== undefined && expectedDigest !== digest))
    throw new WorkflowProtocolError('task snapshot digest mismatch');
  if (!snapshot.roles?.length || !snapshot.states?.[snapshot.flow]?.[snapshot.initial[snapshot.flow]!])
    throw new WorkflowProtocolError('task snapshot cannot be interpreted');
  return snapshot;
}
export function workflowRole(task: WorkflowTaskView, role: string) {
  const snapshot = checkedWorkflow(task);
  const selected = snapshot.roles.find(candidate => candidate.id === role);
  if (!selected) throw new WorkflowProtocolError(`unknown task workflow role: ${role}`);
  return selected;
}

/** Same-job continuation belongs to implementation and assessment positions. */
export function workflowContinuityRoles(snapshot: WorkflowSnapshot): string[] {
  const seats = new Set(Object.values(snapshot.states[snapshot.flow]!).filter(state =>
    (state.kind === 'implementation' || state.kind === 'assessment') && state.waiting_for.startsWith('agent:')
  ).map(state => state.waiting_for.slice('agent:'.length)));
  return snapshot.roles.filter(role => seats.has(role.id)).map(role => role.id);
}
