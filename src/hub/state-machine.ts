import { UNRECORDED_FLOW } from './builtin-machine.js';
import type { WorkflowSnapshot } from '../protocol/workflow.js';
import { matchWorkflowRule } from './workflow-matcher.js';
import type { FoldRule } from './fold-rules.js';
import {
  PROJECT_TASK_ID,
  type ContextRecord,
  type DeriveFn,
  type DerivedState,
  type Flow,
  type Status,
  type Warning,
} from "../protocol/types.js";

import { INITIAL_STATUS, matchFoldRule, waitingFor } from './fold-rules.js';
// Compatibility export for existing cache consumers.
export { WAITING_FOR_BASE } from './fold-rules.js';

/**
 * Derivation. Pure function: no IO, no
 * timestamp consumption, no mutation of inputs. Folding only ever reads
 * content_type + the payload fields ack / verdict / decision, plus the
 * record's role — solely for the reviewing-state withdrawal exception row;
 * everything else in payload is ignored.
 *
 * The transition table is selected by the task's flow ("full" | "direct"
 * | "solo" | "design"); flow is absent = full,
 * so call sites that omit it are unchanged.
 */

/**
 * Round boundary for launch de-duplication (notifier auto-launch): the version
 * of the most recent record that CHANGED the derived status — the record that
 * started the current waiting_for round ("最近一次角色翻转的记录"). Records at or
 * before this version belong to historical rounds; a launch marker there must
 * never block the current round. Returns 0 while no record ever flipped the
 * status (the initial round). Uses the same rule matcher as the cursor fold, so the boundary cannot
 * drift from derivation; flow selects the transition table (absent = full,
 * same default as derive). Warnings never matter here: they gate
 * needs_attention/waiting_for="human", not the status sequence. Pure function.
 */
export function latestStatusFlipVersion(records: readonly ContextRecord[], flow?: Flow, snapshot?: WorkflowSnapshot): number {
  const effectiveFlow: Flow = flow ?? UNRECORDED_FLOW;
  const ordered = [...records].sort((a, b) => a.version - b.version);
  let status: Status = (snapshot?.initial ?? INITIAL_STATUS)[effectiveFlow]!;
  let boundary = 0;
  for (const record of ordered) {
    const next: Status = matchStep(status, record, effectiveFlow, snapshot).to ?? status;
    if (next !== status) {
      status = next;
      boundary = record.version;
    }
  }
  return boundary;
}

export const derive: DeriveFn = (
  task_id: string,
  records: readonly ContextRecord[],
  flow?: Flow,
  snapshot?: WorkflowSnapshot,
): DerivedState | null => {
  if (task_id === PROJECT_TASK_ID) return null;
  const effectiveFlow: Flow = flow ?? UNRECORDED_FLOW;

  // Sort by version without mutating the input. Array#sort is stable (ES2019+),
  // so duplicate versions keep input order.
  const ordered = [...records].sort((a, b) => a.version - b.version);
  const { prevVersion: _cursorInternal, reviewGateWarnings: _gateInternal, ...state } =
    foldOntoCursor(initialCursor(effectiveFlow, snapshot), ordered, effectiveFlow, snapshot);
  return state; // Cursor bookkeeping stays internal — derive's contract remains DerivedState.
};

/**
 * Resumable fold state (read-path cache): exactly the carried
 * state between derive's record steps. `status` is the folded status,
 * `prevVersion` the last folded record version (0 = nothing folded — the
 * structural-anomaly comparator), `warnings` the accumulated warnings, and
 * `reviewGateWarnings` the subset requiring a decision rather than ack.
 */
export interface FoldCursor {
  status: Status;
  prevVersion: number;
  warnings: Warning[];
  /** Exact warning objects (a subset of warnings), never keyed by non-unique version. Internal only. */
  reviewGateWarnings?: Warning[];
}

/** Cursor of an empty sequence per flow (direct/solo start implementing). */
export function initialCursor(flow: Flow, snapshot?: WorkflowSnapshot): FoldCursor {
  return { status: (snapshot?.initial ?? INITIAL_STATUS)[flow]!, prevVersion: 0, warnings: [] };
}

/**
 * Incremental sibling of derive: fold `records` — which must ALL
 * carry versions >= cursor.prevVersion (duplicates are diagnosed), in ascending order after the same
 * stable version sort derive applies — onto a resumed cursor. Byte-equal
 * semantics with folding the whole sequence at once: the cursor carries
 * everything the per-record fold reads. The incoming cursor's warnings array
 * is copied, never mutated (cursors are cached and shared; results escape to
 * callers), and the returned state's array is the new cursor's own.
 */
export function foldOntoCursor(
  cursor: FoldCursor,
  records: readonly ContextRecord[],
  flow: Flow,
  snapshot?: WorkflowSnapshot,
): DerivedState & FoldCursor {
  const ordered = [...records].sort((a, b) => a.version - b.version);

  let status: Status = cursor.status;
  let warnings: Warning[] = [...cursor.warnings];
  let reviewGateWarnings = [...(cursor.reviewGateWarnings ?? [])];
  let prevVersion = cursor.prevVersion;

  for (const record of ordered) {
    const step = matchStep(status, record, flow, snapshot);
    const isGateWarning = (warning: Warning) => reviewGateWarnings.includes(warning);
    // Clear only preceding warnings. Acknowledgement cannot replace a
    // decision at the review catch-all gate; unrelated warnings keep their
    // previous ack/close semantics and survive approve/reject.
    if (step.retainWarnings === 'none') {
      warnings = [];
      reviewGateWarnings = [];
    } else if (step.retainWarnings === 'other') {
      warnings = warnings.filter(warning => !isGateWarning(warning));
      reviewGateWarnings = [];
    } else if (step.retainWarnings === 'review-gate') {
      warnings = warnings.filter(isGateWarning);
    }

    // Structural anomaly (warning order: structural before fold warning).
    if (record.version === prevVersion) {
      warnings.push({ version: record.version, code: "VERSION_DUPLICATE" });
    } else if (record.version !== prevVersion + 1) {
      warnings.push({ version: record.version, code: "VERSION_GAP" });
    }
    prevVersion = record.version;

    status = step.to ?? status;
    if (step.warning !== undefined) {
      const warning: Warning = { version: record.version, code: step.warning };
      warnings.push(warning);
      if (step.reviewGate) {
        reviewGateWarnings.push(warning);
      }
    }
  }

  const needsAttention = warnings.length > 0;
  return {
    status,
    waiting_for: snapshotWaiting(status, needsAttention, flow, snapshot),
    needs_attention: needsAttention,
    warnings,
    prevVersion,
    ...(reviewGateWarnings.length ? { reviewGateWarnings } : {}),
  };
}

export function matchStep(status: string, record: ContextRecord, flow: string, snapshot?: WorkflowSnapshot): FoldRule {
  const rule = snapshot ? matchWorkflowRule(snapshot.rules, status, record, flow) : matchFoldRule(status, record, flow);
  if (!rule) throw new Error(`No workflow rule at ${flow}/${status}`);
  return rule as FoldRule;
}
export function snapshotWaiting(status: string, attention: boolean, flow: string, snapshot?: WorkflowSnapshot) {
  return attention ? 'human' as const : snapshot ? snapshot.states[flow]![status]!.waiting_for : waitingFor(status, false);
}
