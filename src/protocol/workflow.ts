/** Workflow protocol 1. Declarations are input; frozen compiled data is authoritative.
 * These types deliberately do not widen the currently running task protocol. */
import type { AgentRoute } from './agent-route-types.js';
import type { CatalogRule, RecordCatalog } from './record-catalog.js';

export type WorkflowDelivery = 'design' | 'code_changes' | 'revision';
export type WorkflowVerdict = 'pass' | 'blocked_external' | 'fail_code' | 'fail_design';
export interface WorkflowRole {
  id: string;
  name: string;
  skill: string;
  default_route: AgentRoute;
}
export interface WorkNode {
  kind: 'work'; role: string; deliver: WorkflowDelivery[]; next: string;
  references?: { role: string; deliver: 'design' }[];
}
export interface ReviewNode {
  kind: 'review'; role: string; after: string[];
  review_of?: 'delivery' | 'previous_review';
  read_reviews?: string[];
  outcomes: Record<WorkflowVerdict, string | { human: string }>;
  withdraw?: { role: string; to: string };
}
export interface GateNode { kind: 'gate'; approve: string; reject: string }
export interface ClosedNode { kind: 'closed' }
/** Only used by a packaged internal baseline; absent from the public schema. */
export interface LegacyAcceptedNode { kind: 'accepted' }
export type WorkflowNode = WorkNode | ReviewNode | GateNode | ClosedNode;
export interface WorkflowFlow {
  id: string; start: string; exception_gate: string; nodes: Record<string, WorkflowNode>;
}
export interface WorkflowDeclaration {
  protocol_version: 1; id: string; roles: WorkflowRole[]; flows: WorkflowFlow[];
}
export type NormalizedReviewNode = ReviewNode & { review_of: 'delivery' | 'previous_review'; read_reviews: string[] };
export type NormalizedWorkflowDeclaration = Omit<WorkflowDeclaration, 'flows'> & {
  flows: (Omit<WorkflowFlow, 'nodes'> & { nodes: Record<string, Exclude<WorkflowNode, ReviewNode> | NormalizedReviewNode> })[];
};
/** Trusted provenance stored only in the packaged old-task freeze artifact. */
export type LegacyWorkflowDeclaration = Omit<NormalizedWorkflowDeclaration, 'flows'> & {
  flows: (Omit<WorkflowFlow, 'nodes'> & { nodes: Record<string, WorkflowNode | LegacyAcceptedNode> })[];
};
export interface StateProperties {
  /** accepted is ONLY valid in the packaged legacy freeze product. */
  readonly kind: 'proposal' | 'implementation' | 'assessment' | 'gate' | 'closed' | 'accepted';
  readonly waiting_for: `agent:${string}` | 'human' | 'none';
  readonly terminal: boolean;
  readonly absorbing: boolean;
  readonly human_gate: boolean;
}
export interface WorkflowPosition {
  readonly flow: string;
  readonly position: string;
  readonly node: WorkflowNode | LegacyAcceptedNode;
  /** Static review chain facts; never grants access to review contents. */
  readonly delivery_sources: readonly string[];
  readonly review_ancestors: readonly string[];
}
export interface WorkflowCatalog extends RecordCatalog {
  readonly flows: readonly { id: string; start: string; exception_gate: string; closed: string }[];
  readonly positions: readonly WorkflowPosition[];
  readonly form_positions: Readonly<Record<string, { flow: string; position: string }>>;
  readonly actions: readonly {
    id: string; form: string; flow: string; position: string; role: string;
    rule_id: string; to: string; outcome?: string; route: 'normal' | 'human';
  }[];
}
export interface WorkflowRuleEffect {
  readonly flow: string;
  readonly position: string;
  readonly to: string;
  readonly normal: boolean;
  readonly dormant?: boolean;
  readonly delivery?: WorkflowDelivery;
  readonly review?: {
    readonly after: readonly string[];
    readonly review_of: 'delivery' | 'previous_review';
    readonly read_reviews: readonly string[];
    readonly outcomes: ReviewNode['outcomes'];
  };
  readonly enters_gate: boolean;
  readonly leaves_gate: boolean;
  readonly counts_round: boolean;
  /** Work positions reached by fail_design whose next implementation must respond. */
  readonly expected_revision?: readonly string[];
}
export interface CompiledWorkflow {
  readonly rules: readonly CatalogRule[];
  readonly initial: Readonly<Record<string, string>>;
  readonly states: Readonly<Record<string, Readonly<Record<string, StateProperties>>>>;
  readonly catalog: WorkflowCatalog;
  readonly ruleEffects: Readonly<Record<string, readonly WorkflowRuleEffect[]>>;
}
export interface FrozenWorkflowRole extends WorkflowRole {
  readonly skill_body: string;
  readonly skill_source: string;
}
export interface WorkflowSnapshot extends CompiledWorkflow {
  readonly workflow_protocol_version: 1;
  readonly id: string;
  readonly flow: string;
  readonly declaration: NormalizedWorkflowDeclaration | LegacyWorkflowDeclaration;
  readonly roles: readonly FrozenWorkflowRole[];
  readonly source: string;
  readonly digest: string;
}
/** An internal packaged artifact, never accepted as a public declaration. */
export interface LegacyWorkflowBaseline extends CompiledWorkflow {
  readonly workflow_protocol_version: 1;
  readonly baseline: string;
  readonly provenance: string;
  readonly declaration: LegacyWorkflowDeclaration;
}
export interface WorkflowDiagnostic {
  readonly code: 'STRUCTURE' | 'REFERENCE' | 'REACHABILITY' | 'PROGRESS' | 'COMPILED';
  /** JSON Pointer into the declaration (RFC 6901). */
  readonly path: string;
  readonly reference?: string;
  readonly reason: string;
}

/** Structural node/delivery tags, independent of user role and position IDs. */
export const WORKFLOW_KINDS = { work: 'work', review: 'review' } as const;
export const WORKFLOW_DELIVERIES = { design: 'design' } as const;
