/** Internal collaboration data contract. Names are data, never engine vocabulary.
 * These definitions do not narrow the open, explicit append envelope. */
export interface CatalogRole {
  readonly id: string;
  readonly label: string;
  readonly waiting_for: string;
  readonly human: boolean;
}
export interface CatalogField {
  readonly path: string;
  readonly shape: string;
  readonly meaning: string;
  readonly source: 'author' | 'machine' | 'selection';
  readonly required: 'always' | 'form' | 'code-change' | 'optional';
  readonly values?: readonly string[];
}
export interface CatalogOutcome {
  readonly value: string;
  readonly meaning: string;
  readonly effect: 'advance' | 'return' | 'end';
  readonly response?: {
    readonly families: readonly string[];
    readonly followup: 'none' | 'delivery-family';
  };
}
export interface OutcomeSet {
  readonly id: string;
  readonly field: 'verdict' | 'decision';
  readonly outcomes: readonly CatalogOutcome[];
}
export interface EnvelopeTemplate {
  readonly id: string;
  readonly content_type: string;
  readonly constants: Readonly<Record<string, string | boolean>>;
}
export interface CatalogForm {
  readonly id: string;
  readonly label: string;
  readonly authors: readonly string[];
  readonly family: string;
  readonly phase: 'initial' | 'response' | 'evaluation' | 'supplement' | 'withdrawal' | 'ack' | 'decision' | 'repair' | 'reference';
  readonly intent: string;
  readonly envelope: string;
  readonly body_template: string;
  readonly fields: readonly string[];
  readonly reference: { readonly target: 'none' | 'delivery' | 'return' | 'source'; readonly required: boolean };
  readonly outcome_set?: string;
  readonly outcome_values?: readonly string[];
  /** Author-only declaration used by the opt-in constructor, never inferred from git. */
  readonly code_evidence?: { readonly changed: string; readonly reason: string };
}
export interface RuleBinding {
  readonly rule_id: string;
  readonly kind: 'normal' | 'diagnostic';
  readonly forms: readonly string[];
  readonly lifecycle: readonly ('delivery' | 'evaluation' | 'return' | 'withdrawal' | 'end' | 'clear-warnings' | 'supplement' | 'reference')[];
}
export interface RecordCatalog {
  readonly intent_parameters?: readonly { readonly name: string; readonly shape: 'string' | 'string-array' | 'integer' | 'object'; readonly required: boolean; readonly meaning: string }[];
  readonly roles: readonly CatalogRole[];
  readonly fields: readonly CatalogField[];
  readonly outcomes: readonly OutcomeSet[];
  readonly envelopes: readonly EnvelopeTemplate[];
  readonly body_templates: readonly string[];
  readonly forms: readonly CatalogForm[];
  readonly bindings: readonly RuleBinding[];
  /** A response may require another response first. This is not a state edge. */
  readonly dependencies: readonly { readonly form: string; readonly requires: string }[];
}

export interface CatalogPredicate {
  readonly flow?: readonly string[];
  readonly status?: readonly string[];
  readonly content_type?: string;
  readonly role?: string;
  readonly ack?: 'true' | 'not-true';
  readonly verdict?: readonly string[];
  readonly decision?: readonly string[];
}
export interface CatalogRule {
  readonly id: string;
  readonly authors: readonly string[];
  readonly when: CatalogPredicate;
  readonly to?: string;
  readonly warning?: string;
  readonly retainWarnings?: string;
  readonly reviewGate?: boolean;
}
export interface CatalogMachine {
  readonly rules: readonly CatalogRule[];
  readonly initial: Readonly<Record<string, string>>;
  readonly waiting: Readonly<Record<string, string>>;
}
export type CatalogDiagnosticCode =
  | 'INVALID_CATALOG' | 'INVALID_PREDICATE' | 'DUPLICATE_ID' | 'UNKNOWN_ROLE'
  | 'MISSING_TEMPLATE' | 'UNKNOWN_FIELD' | 'UNKNOWN_OUTCOME' | 'INVALID_BINDING'
  | 'AUTHOR_MISMATCH' | 'MISSING_RESPONSE_FORM' | 'DEPENDENCY_CYCLE'
  | 'OUTCOME_ROUTE_GAP' | 'UNREACHABLE_STATE' | 'UNREACHABLE_RULE_POSITION' | 'SHADOWED_RULE';
export interface CatalogDiagnostic {
  readonly code: CatalogDiagnosticCode;
  readonly severity: 'structure' | 'semantic';
  readonly message: string;
  readonly form_id?: string;
  readonly rule_id?: string;
  readonly flow?: string;
  readonly status?: string;
  readonly outcome?: string;
  readonly actual?: {
    readonly rule_id: string;
    readonly next_status: string;
    readonly waiting_for: string | null;
    readonly warning: string | null;
    readonly review_gate: boolean;
    readonly retain_warnings: string;
  };
}
export interface CompiledCatalog {
  readonly catalog_version: string;
  readonly quality: 'complete' | 'partial' | 'unavailable';
  readonly catalog: RecordCatalog;
  readonly machine: CatalogMachine;
  readonly diagnostics: readonly CatalogDiagnostic[];
  readonly reachable: Readonly<Record<string, readonly string[]>>;
}
