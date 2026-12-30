/** Pure launch eligibility policy. I/O and per-task memory belong to the engine;
 * the policy consumes observed facts and returns decisions plus memory updates.
 */
import { assertLaunchStateGate } from '../../protocol/launch-policy.js';
import { launchBlocked } from '../launcher/launch.js';
import type { StateAuto, StateTask } from './shared-contracts.js';
import { autoWhitelisted } from './shared-contracts.js';

export interface RoundState { readonly waitingFor: string; readonly version: number }
export interface QuietStreak extends RoundState { readonly streak: number }
export interface PollEligibilityFacts {
  readonly task: Readonly<StateTask>;
  readonly before: Readonly<StateTask> | undefined;
  readonly baseline: boolean;
  readonly recovered: boolean;
  readonly gate: string | null;
  readonly whitelisted: boolean;
  readonly dedup: string;
  readonly noteWake: boolean;
  readonly streak: QuietStreak | undefined;
  readonly attempted: RoundState | undefined;
  /** Queried by the engine only if the first evaluation selects catch-up. */
  readonly catchupAllowed?: boolean;
}
export type PollEligibilityDecision = {
  readonly action: string;
  readonly quiet: boolean;
} & ({ readonly catchup: true; readonly nextStreak: QuietStreak }
  | { readonly catchup: false; readonly nextStreak?: QuietStreak });
export interface EdgeEligibilityFacts {
  readonly task: Readonly<StateTask>;
  readonly flowMode: string;
  readonly auto: StateAuto | undefined;
  readonly attentionRising: boolean;
  readonly approvalEntering: boolean;
  readonly waitingForChanged: boolean;
  readonly noteWake: boolean;
  readonly catchup: boolean;
}
export type EdgeEligibilityDecision =
  | { readonly kind: 'attention' | 'approval' | 'none' | 'manual' }
  | { readonly kind: 'gate'; readonly reason: string }
  | { readonly kind: 'whitelist' | 'launch' | 'catchup'; readonly role: string };

/** Same injection boundary as the lane ports, with synchronous, pure operations.
 * A replacement must preserve the fact/decision contract; no storage or launcher access.
 */
export interface NotifierEligibilityPort {
  gateReason(task: Readonly<StateTask>): string | null;
  whitelisted(auto: StateAuto | undefined, role: string): boolean;
  dedup: typeof launchBlocked;
  poll(facts: PollEligibilityFacts): PollEligibilityDecision;
  edge(facts: EdgeEligibilityFacts): EdgeEligibilityDecision;
}

function autoGateReason(task: Readonly<StateTask>): string | null {
  if (task.needs_attention) return 'needs_attention set';
  try {
    assertLaunchStateGate({ kind: 'round', task_id: task.task_id, role: task.waiting_for.slice('agent:'.length), fresh: false, via: 'auto' }, task);
  } catch (error) { return (error as Error).message; }
  return null;
}

function decidePoll(facts: PollEligibilityFacts): PollEligibilityDecision {
  const { task, before, baseline, recovered, gate, whitelisted, dedup, noteWake, streak, attempted } = facts;
  const result = (action: string): PollEligibilityDecision => ({ action, quiet: false, catchup: false });
  const role = task.waiting_for.slice('agent:'.length);
  if (recovered) return result('none (recovery edge — first tasks[] sight after degraded/vanished; flow edges suppressed this poll)');
  if (gate !== null) return result(`withheld (gate: ${gate})`);
  if (!whitelisted) return result(`withheld (role '${role}' not in launch whitelist)`);
  if (dedup === 'fresh') {
    if (baseline) return result('none (baseline poll; acting is edge-triggered)');
    const beforeWf = before?.waiting_for ?? 'none';
    if (beforeWf !== task.waiting_for || before?.status !== task.status) return result(`launch (waiting_for edge ${beforeWf} → ${task.waiting_for})`);
    if (noteWake) return result('launch (non-ack note edge)');
    // Older hubs cannot prove a stable round-state; they remain edge-triggered.
    if (task.version === undefined) return result('none (no waiting_for edge since last poll)');
    const nextStreak: QuietStreak = {
      waitingFor: task.waiting_for, version: task.version,
      streak: streak?.waitingFor === task.waiting_for && streak.version === task.version ? streak.streak + 1 : 1,
    };
    const attemptedThisState = attempted?.waitingFor === task.waiting_for && attempted.version === task.version;
    if (nextStreak.streak >= 2 && !attemptedThisState) {
      return facts.catchupAllowed === false
        ? { action: "none (catch-up withheld: an observed stop cancelled this round's launch; a new human instruction or round re-arms it)", quiet: true, catchup: false, nextStreak }
        : { action: 'launch (catch-up)', quiet: true, catchup: true, nextStreak };
    }
    return { action: attemptedThisState
      ? 'none (no waiting_for edge since last poll; catch-up already attempted for this round-state)'
      : 'none (no waiting_for edge since last poll)', quiet: true, catchup: false, nextStreak };
  }
  if (dedup.startsWith('launched@')) return result(`none (already launched; ${dedup})`);
  const edge = !baseline && ((before?.waiting_for ?? 'none') !== task.waiting_for || noteWake);
  return result(edge
    ? `launch attempt this poll (dedup re-read inside autoLaunch; poll read ${dedup})`
    : `none this poll; an edge would re-read the log (dedup ${dedup})`);
}

export const DEFAULT_NOTIFIER_ELIGIBILITY: NotifierEligibilityPort = {
  gateReason: autoGateReason,
  whitelisted: autoWhitelisted,
  dedup: launchBlocked,
  poll: decidePoll,
  edge(facts) {
    const { task, flowMode, auto, attentionRising, approvalEntering, waitingForChanged, noteWake, catchup } = facts;
    if (attentionRising) return { kind: 'attention' };
    if (approvalEntering) return { kind: 'approval' };
    const role = task.waiting_for.slice('agent:'.length);
    if (!waitingForChanged && !noteWake) {
      return catchup && flowMode === 'auto' && task.waiting_for.startsWith('agent:')
        ? { kind: 'catchup', role } : { kind: 'none' };
    }
    if (task.waiting_for === 'none') return { kind: 'none' };
    if (flowMode !== 'auto') return { kind: 'manual' };
    const gate = this.gateReason(task);
    if (gate !== null) return { kind: 'gate', reason: gate };
    if (!this.whitelisted(auto, role)) return { kind: 'whitelist', role };
    return { kind: 'launch', role };
  },
};
