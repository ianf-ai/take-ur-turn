import type { CatalogField } from './record-catalog.js';

export interface GuidanceDiagnostic {
  code: string;
  explanation: string;
  source_version?: number;
}
export interface GuidanceEffect {
  next_status: string;
  warning: string | null;
  review_gate: boolean;
  retain_warnings: string;
}
export interface RouteEvidence {
  provider: string;
  rule_id?: string;
  waiting_for?: string;
  explanation: string;
}
export interface ResponseObligation {
  id: string;
  source_version: number;
  source_kind: string;
  source_summary: string;
  /** Source rationale verbatim; a summary never substitutes for reject reasons. */
  source_body: string;
  recipient_role: string;
  response_family: string;
  dependencies: string[];
  route_evidence: RouteEvidence;
  response_version?: number;
  disposition: 'pending' | 'waiting_dependency' | 'unroutable' | 'ended' | 'responded';
  explanation: string;
}
export interface UnresolvedReturn {
  source_version: number;
  source_kind: string;
  source_summary: string;
  source_body: string;
  outcome?: string;
  target_state?: 'absent' | 'invalid' | 'conflict' | 'multiple';
  disposition: 'unroutable' | 'ended';
  effect: GuidanceEffect;
  explanation: string;
}
export interface GuidanceAction {
  id: string;
  intent: string;
  form_id: string;
  label: string;
  phase: string;
  availability: 'ready' | 'needs_input' | 'blocked';
  content_type: string;
  fields: Record<string, unknown>;
  references: { version: number; reason: string }[];
  required_inputs: { path: string; required: CatalogField['required']; definition: CatalogField }[];
  effect: GuidanceEffect;
  explanation: string;
  /** Exact diagnostic addressed by this correction alternative. */
  repair?: { code: string; version: number; field: string };
}
export interface PublicationGuidance {
  schema_version: 1;
  catalog_version: string;
  basis_version: number;
  scope: 'task' | 'project';
  quality: 'complete' | 'partial' | 'unavailable' | 'not_applicable';
  by_role: Record<string, { actions: GuidanceAction[]; pending_returns: ResponseObligation[]; messages: string[] }>;
  unresolved_returns: UnresolvedReturn[];
  field_definitions: Record<string, CatalogField>;
  diagnostics: GuidanceDiagnostic[];
  messages: string[];
}
