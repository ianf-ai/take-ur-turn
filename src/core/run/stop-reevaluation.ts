import { userInfo } from 'node:os';
import { RunStore, probe, type RunMeta } from './store.js';
import { CONTROL_PROTOCOL, STOP_SCOPE } from './protocol.js';
import { assertRunIdentity } from './validation.js';

function eligible(m: RunMeta): boolean {
  return m.control_protocol === CONTROL_PROTOCOL && !!m.ended_at && !!m.root_exited_at &&
    m.stop_request?.result?.success === false && m.stop_request.result.scope === STOP_SCOPE &&
    m.stop_request.reevaluation === undefined;
}

/** Re-read and probe under the metadata lock. No signals, request replay or
 * rewriting of the original result; a non-negative probe writes nothing. */
export async function reevaluateStop(store: RunStore, initial: RunMeta, alive: typeof probe = probe): Promise<RunMeta> {
  if (!eligible(initial)) return initial;
  return store.updateMeta(initial.run_id, current => {
    assertRunIdentity(current, initial);
    const r = current.stop_request!;
    if (r?.id !== initial.stop_request!.id || JSON.stringify(r.result) !== JSON.stringify(initial.stop_request!.result)) {
      throw new Error('stop result identity changed; reevaluation unverified');
    }
    if (!eligible(current) || alive(-current.pgid) !== false) return current;
    return { ...current, stop_request: { ...r, reevaluation: {
      reevaluated_at: new Date().toISOString(), reevaluated_by: `${userInfo().username}:pid=${process.pid}`,
      group_alive: false, result_ref: { request_id: r.id, completed_at: r.result!.completed_at },
    } } };
  }, { skipUnchanged: true });
}
