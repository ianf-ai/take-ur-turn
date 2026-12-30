import {validInputDelivery} from './input-types.js';
import { WINDOWS_PROTOCOL, validateWindowsMeta } from './windows-protocol.js';
import type { RunMeta } from './meta.js';
import { CONTROL_PROTOCOL, STOP_SCOPE } from './protocol.js';
const date = (s: unknown): boolean => typeof s === 'string' && Number.isFinite(Date.parse(s));
/** Completion only trusts a positive re-probe tied to this sealed POSIX result. */
export function hasStopReevaluation(m: RunMeta): boolean {
  const r = m.stop_request; const e = r?.reevaluation;
  return m.control_protocol === CONTROL_PROTOCOL && date(m.ended_at) && date(m.root_exited_at) &&
    r?.phase === 'incomplete' && r.result?.success === false && r.result.scope === STOP_SCOPE &&
    !!e && date(e.reevaluated_at) && typeof e.reevaluated_by === 'string' && !!e.reevaluated_by &&
    e.group_alive === false && e.result_ref?.request_id === r.id && e.result_ref.completed_at === r.result.completed_at;
}
/** Unknown protocol versions remain readable, but cannot acquire control. */
export function validateControlMeta(m: RunMeta): void {
  if(m.input_delivery!==undefined&&!validInputDelivery(m.input_delivery))throw Error('invalid input delivery');
  if (m.control_protocol !== undefined && typeof m.control_protocol !== 'string') throw new Error('invalid control protocol');
  if (m.control_protocol === WINDOWS_PROTOCOL) { validateWindowsMeta(m); return; }
  if (m.control_protocol !== CONTROL_PROTOCOL || m.stop_request === undefined) return;
  const r = m.stop_request as import('./protocol.js').StopRequest;
  if (!r || typeof r.id !== 'string' || !/^[a-f0-9]{32}$/.test(r.id) || !date(r.requested_at) ||
      typeof r.requested_by !== 'string' || !r.requested_by || r.requested_at !== m.stopped_at || r.requested_by !== m.stopped_by || m.status !== 'stopped' ||
      !['requested', 'cooperative', 'term', 'kill', 'completed', 'incomplete'].includes(r.phase) || !Array.isArray(r.signals) || r.signals.length > 3) throw new Error('invalid stop request');
  for (const a of r.signals) {
    if (!a || !['SIGINT', 'SIGTERM', 'SIGKILL'].includes(a.signal) || a.target !== (a.signal === 'SIGINT' ? m.pid : -m.pgid) || !date(a.intended_at) ||
        !['uncertain', 'sent', 'esrch', 'error'].includes(a.delivery) || (a.sent_at !== undefined && !date(a.sent_at))) throw new Error('invalid stop signal evidence');
  }
  if (r.result !== undefined) {
    const result = r.result;
    if (!result || !['cooperative', 'forced-term', 'forced-kill', 'already-ended', 'incomplete'].includes(result.outcome) ||
        typeof result.success !== 'boolean' || !date(result.completed_at) || typeof result.root_exited !== 'boolean' ||
        ![true, false, null].includes(result.group_alive) || result.scope !== STOP_SCOPE || result.descendants_check !== 'not-performed' ||
        result.success !== (result.outcome !== 'incomplete') ||
        (result.success && (!result.root_exited || result.group_alive !== false || !m.ended_at || r.phase !== 'completed')) ||
        (!result.success && r.phase !== 'incomplete')) throw new Error('invalid persisted stop result');
  } else if (r.phase === 'completed' || r.phase === 'incomplete') throw new Error('stop terminal phase without persisted result');
  if (r.reevaluation !== undefined && !hasStopReevaluation(m)) throw new Error('invalid stop reevaluation');
}
export function assertRunIdentity(m: RunMeta, initial: RunMeta): void {
  if (m.control_protocol === WINDOWS_PROTOCOL && JSON.stringify(m.windows?.identity) !== JSON.stringify(initial.windows?.identity)) throw new Error('Windows run identity changed');
  if (m.run_id !== initial.run_id || m.pid !== initial.pid || m.pgid !== initial.pgid || m.supervisor_pid !== initial.supervisor_pid ||
      m.started_at !== initial.started_at || m.cwd !== initial.cwd || m.control_protocol !== initial.control_protocol) throw new Error('run identity changed; control unverified');
}
