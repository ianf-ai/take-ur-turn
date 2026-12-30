import type { GuidanceAction } from './publication-guidance.js';

export interface PublishIntentInput {
  task_id: string;
  role: string;
  intent: string;
  outcome?: string;
  /** Action ids or response-obligation ids from the last read. */
  targets?: string[];
  primary_target?: string;
  fields: Record<string, unknown>;
  expected_version: number;
  catalog_version: string;
  agent?: string;
  model?: string;
}
export interface ResolvedIntent {
  form_id: string;
  content_type: string;
  ref_version?: number;
  response_refs?: number[];
  targets: string[];
  catalog_version: string;
}
export type IntentErrorCode = 'MISSING_INPUTS' | 'INPUT_CONFLICT' | 'UNKNOWN_INTENT' | 'NOT_APPLICABLE'
  | 'AMBIGUOUS_TARGET' | 'INVALID_TARGET' | 'RELATION_UNKNOWN' | 'CATALOG_CONFLICT' | 'VERSION_CONFLICT';
export interface IntentFailure {
  code: IntentErrorCode;
  reason: string;
  field?: string;
  target?: string;
  missing_inputs?: string[];
  observed_version: number;
  catalog_version: string;
  candidates: GuidanceAction[];
}
/** A construction failure guarantees no append was attempted. */
export class IntentError extends Error {
  readonly code: IntentErrorCode;
  constructor(readonly details: IntentFailure) {
    super(details.reason);
    this.name = 'IntentError';
    this.code = details.code;
  }
}
