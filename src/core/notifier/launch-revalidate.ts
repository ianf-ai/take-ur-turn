import { assertWorkflowProtocol } from '../../protocol/workflow-consumption.js';
import { assertLaunchStateGate } from '../../protocol/launch-policy.js';
import { hubRead } from '../hub-client.js';
import { checkedWorkflow } from '../../protocol/workflow-consumption.js';
import { derive } from '../../hub/state-machine.js';
import type { StateResponse } from './shared-contracts.js';
import type { ContextRecord } from '../../protocol/types.js';

// --- defaults --------------------------------------------------------------------

/** in-lock staleness revalidation for auto launches — the PRODUCTION
 *  gate shared by the Notifier wiring and its tests. Throws when the plan is
 *  stale; NEVER resolves on missing evidence:
 *  - the task must still be visible and waiting for the SAME role, without
 *    attention, not pending_approval/approved/closed (fresh /state);
 *  - the task log read must SUCCEED (a read failure is not permission);
 *  - the log must be version-consistent with the state snapshot (a log newer
 *    than the fold refreshes the state once, bounded — then refuses);
 *  - any close decision in the log is stale (closed is absorbing);
 *  - the latest launch marker for the role must be this plan's own attempt
 *    (another launcher — typically a manual resume — already served the
 *    generation). */
export function createHeadlessRevalidate(input: {
  stateUrl: string;
  fetchState: (url: string) => Promise<StateResponse>;
  readLog: (taskId: string) => Promise<ContextRecord[]>;
}): (taskId: string, role: string, attemptId: string) => Promise<void> {
  return async (taskId: string, role: string, attemptId: string) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const state = await input.fetchState(`${input.stateUrl}?include=closed`);
      assertWorkflowProtocol(state);
      const entry = state.tasks.find(task => task.task_id === taskId);
      if (entry === undefined) throw new Error(`task ${taskId} no longer visible on the Hub`);
      if (!entry.workflow_snapshot) {
        const read = await hubRead(input.stateUrl.replace(/\/state.*$/u, ''), taskId);
        checkedWorkflow(read, entry.workflow_digest);
        entry.workflow_snapshot = read.workflow_snapshot!;
      }
      assertLaunchStateGate({kind: 'round', task_id: taskId, role, fresh: false, via: 'auto'}, entry);
      let records: ContextRecord[];
      try {
        records = await input.readLog(taskId);
      } catch (e) {
        throw new Error(`task log unreadable, cannot confirm gate freshness: ${(e as Error).message}`);
      }
      const logMax = records.reduce((max, record) => Math.max(max, record.version), 0);
      if (typeof entry.version === "number" && Number.isSafeInteger(entry.version) && logMax > entry.version) {
        if (attempt === 0) continue; // log newer than the fold snapshot — one bounded refresh
        throw new Error(`task log (v${logMax}) kept advancing past /state (v${entry.version}); cannot establish a consistent gate`);
      }
      const replay = derive(taskId, records, entry.flow, entry.workflow_snapshot);
      if (replay && entry.workflow_snapshot?.states[entry.workflow_snapshot.flow]?.[replay.status]?.absorbing) throw new Error('task log has entered absorbing position');
      let markerAttempt: string | undefined;
      let markerVersion = 0;
      for (const record of records) {
        const launch = record.content_type === "note" ? (record.payload as { launch?: { role?: string; attempt_id?: string } }).launch : undefined;
        if (launch?.role === role && record.version >= markerVersion) { markerVersion = record.version; markerAttempt = launch.attempt_id; }
      }
      if (markerAttempt !== undefined && markerAttempt !== attemptId) {
        throw new Error(`generation already served by another attempt's launch marker (v${markerVersion})`);
      }
      return;
    }
    throw new Error("could not establish a consistent gate");
  };
}
