/** Ordered, host-neutral fold policy. First matching row wins, including diagnostics.
 * Changing a transition belongs here; the replay engine only matches and applies rows.
 */
import { recordRule } from './record-catalog-data.js';
import { REVIEW_VERDICTS } from '../protocol/record-vocabulary.js';
import { matchFoldRuleIn } from '../protocol/catalog-rule.js';
import type { ContextRecord, Flow, Status, WaitingFor, WarningCode, PublicationRole } from '../protocol/types.js';

export const INITIAL_STATUS: Record<Flow, Status> = {
  full: 'designing', direct: 'implementing', solo: 'implementing', design: 'designing',
};

export const WAITING_FOR_BASE: Record<Status, WaitingFor> = {
  designing: 'agent:architect', implementing: 'agent:executor', reviewing: 'agent:reviewer',
  revising: 'agent:executor', pending_approval: 'human', approved: 'human', closed: 'none',
};

export function waitingFor(status: Status, needsAttention: boolean): WaitingFor {
  return needsAttention ? 'human' : WAITING_FOR_BASE[status]!;
}

/** Warning retention applies to preceding warnings, before this record's diagnostics. */
export type WarningRetention = 'all' | 'none' | 'review-gate' | 'other';
export interface FoldRule {
  readonly id: string;
  /** Collaboration authorship only; the fold matcher never reads this field. */
  readonly authors: readonly PublicationRole[];
  readonly when: {
    readonly flow?: readonly Flow[];
    readonly status?: readonly Status[];
    readonly content_type?: string;
    readonly role?: string;
    readonly ack?: 'true' | 'not-true';
    readonly verdict?: readonly string[];
    readonly decision?: readonly string[];
  };
  /** Absent means preserve the current status. */
  readonly to?: Status;
  readonly warning?: WarningCode;
  readonly retainWarnings?: WarningRetention;
  readonly reviewGate?: boolean;
}

export const FOLD_RULES: readonly FoldRule[] = [
  // Notes precede closed absorption. Only a non-ack executor note reclaims review.
  { ...recordRule('executor-note-reclaim'), when: { flow: ['full', 'direct', 'solo'], content_type: 'note', status: ['reviewing'], role: 'executor', ack: 'not-true' }, to: 'revising' },
  { ...recordRule('ack-note'), when: { content_type: 'note', ack: 'true' }, retainWarnings: 'review-gate' },
  { ...recordRule('ordinary-note'), when: { content_type: 'note' } },
  // Close is valid everywhere and idempotent; other records cannot leave closed.
  { ...recordRule('close'), when: { content_type: 'decision', decision: ['close'] }, to: 'closed', retainWarnings: 'none' },
  { ...recordRule('closed-absorb'), when: { status: ['closed'] }, warning: 'CLOSED_ABSORB' },
  { ...recordRule('design-review'), when: { flow: ['design'], status: ['designing'], content_type: 'design' }, to: 'reviewing' },
  { ...recordRule('design-implement'), when: { flow: ['full'], status: ['designing'], content_type: 'design' }, to: 'implementing' },
  { ...recordRule('reference-design'), when: { flow: ['direct', 'solo'], status: ['implementing'], content_type: 'design' } },
  { ...recordRule('code-review'), when: { flow: ['full', 'direct'], status: ['implementing'], content_type: 'code_changes' }, to: 'reviewing' },
  { ...recordRule('solo-code-approval'), when: { flow: ['solo'], status: ['implementing'], content_type: 'code_changes' }, to: 'pending_approval' },
  { ...recordRule('review-approval'), when: { flow: ['full', 'direct', 'design'], status: ['reviewing'], content_type: 'review', verdict: ['pass', 'blocked_external'] }, to: 'pending_approval' },
  { ...recordRule('review-fail-code'), when: { flow: ['full', 'direct'], status: ['reviewing'], content_type: 'review', verdict: ['fail_code'] }, to: 'revising' },
  { ...recordRule('review-fail-design'), when: { flow: ['full', 'design'], status: ['reviewing'], content_type: 'review', verdict: ['fail_design'] }, to: 'designing' },
  // Every remaining legal review enters the human gate. Ack cannot clear its warning.
  { ...recordRule('review-human-gate'), when: { content_type: 'review', verdict: REVIEW_VERDICTS }, to: 'pending_approval', warning: 'OUT_OF_TABLE', reviewGate: true },
  // Invalid verdict diagnostic precedence is deliberately narrower than the catch-all.
  { ...recordRule('invalid-review'), when: { flow: ['full', 'direct', 'design'], status: ['reviewing'], content_type: 'review' }, warning: 'INVALID_VERDICT' },
  { ...recordRule('revision-review'), when: { flow: ['full', 'direct'], status: ['revising'], content_type: 'revision' }, to: 'reviewing' },
  { ...recordRule('full-initial-revision'), when: { flow: ['full'], status: ['implementing'], content_type: 'revision' }, to: 'reviewing' },
  { ...recordRule('solo-revision-approval'), when: { flow: ['solo'], status: ['implementing'], content_type: 'revision' }, to: 'pending_approval' },
  { ...recordRule('approve'), when: { status: ['pending_approval'], content_type: 'decision', decision: ['approve'] }, to: 'approved', retainWarnings: 'other' },
  { ...recordRule('reject-revise'), when: { flow: ['full', 'direct'], status: ['pending_approval'], content_type: 'decision', decision: ['reject'] }, to: 'revising', retainWarnings: 'other' },
  { ...recordRule('reject-redesign'), when: { flow: ['design'], status: ['pending_approval'], content_type: 'decision', decision: ['reject'] }, to: 'designing', retainWarnings: 'other' },
  { ...recordRule('reject-implement'), when: { flow: ['solo'], status: ['pending_approval'], content_type: 'decision', decision: ['reject'] }, to: 'implementing', retainWarnings: 'other' },
  { ...recordRule('out-of-table'), when: {}, warning: 'OUT_OF_TABLE' },
];

/** Generic matcher: no content-type, flow or status policy lives in the engine. */
export function matchFoldRule(status: Status, record: ContextRecord, flow: Flow): FoldRule {
  return matchFoldRuleIn(FOLD_RULES, status, record, flow)!;
}

export { matchFoldRuleIn } from '../protocol/catalog-rule.js';
