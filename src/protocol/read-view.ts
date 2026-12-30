/** Read-only presentation protocol. A view neither grants access nor changes publication. */
import type { ContextRecord, Cast, PublicationOptions, Status, CheckoutRoute } from './types.js';
import type { WorkflowSnapshot } from './workflow.js';
import type {
  GuidanceAction, PublicationGuidance, ResponseObligation, UnresolvedReturn,
} from './publication-guidance.js';

export type ReadViewQuality = 'complete' | 'partial' | 'unavailable' | 'not_applicable';
export type ReadViewRequest = { kind: 'turn'; position?: string | undefined } | { kind: 'records'; versions: number[] };
export interface ContentRef { version: number; visibility: 'full' | 'index' }
export type RecordRelation =
  | { kind: 'current_delivery' | 'reference' | 'history' | 'unknown' }
  | { kind: 'replaced_by'; version: number }
  | { kind: 'returned' | 'withdrawn'; source_version: number }
  | { kind: 'responded_by'; version: number };
export interface ReadRecordIndex {
  version: number;
  role: string;
  content_type: string;
  timestamp: string;
  position?: string;
  summary: string;
  content_ref: ContentRef;
  relations: RecordRelation[];
  /** Duplicate versions retain one index row per original record. */
  ambiguous?: true;
}
export interface ReadContextGap { code: string; versions: number[] }
export type ResponseObligationView = Omit<ResponseObligation, 'source_summary' | 'source_body'> & {
  content_ref: ContentRef;
};
export type UnresolvedReturnView = Omit<UnresolvedReturn, 'source_summary' | 'source_body' | 'outcome'> & {
  content_ref: ContentRef;
};
export type PublicationGuidanceView = Omit<PublicationGuidance, 'by_role' | 'unresolved_returns'> & {
  by_role: Record<string, {
    actions: GuidanceAction[];
    pending_returns: ResponseObligationView[];
    messages: string[];
  }>;
  unresolved_returns: UnresolvedReturnView[];
};
export interface ReadSnapshot {
  task_id: string;
  title: string;
  description?: string;
  versions: readonly ContextRecord[];
}
export interface TaskReadSnapshot extends ReadSnapshot {
  description: string;
  flow: string;
  status: Status;
  cast?: Cast;
  checkout?: CheckoutRoute;
  workflow_snapshot: WorkflowSnapshot;
  publication_options?: PublicationOptions;
}
interface ReadViewBase {
  task_id: string;
  title: string;
  description?: string;
  versions: ContextRecord[];
  record_index: ReadRecordIndex[];
  publication_guidance_view: PublicationGuidanceView;
  quality: ReadViewQuality;
  needs_context: ReadContextGap[];
}
export interface ProjectTurnView extends ReadViewBase {
  read_view: { schema_version: 1; kind: 'turn'; basis_version: number; quality: ReadViewQuality };
}
export interface TaskTurnView extends ReadViewBase {
  description: string;
  flow: string;
  status: Status;
  cast?: Cast;
  checkout?: CheckoutRoute;
  workflow_snapshot: WorkflowSnapshot;
  publication_options?: PublicationOptions;
  read_view: {
    schema_version: 1; kind: 'turn'; basis_version: number; quality: ReadViewQuality;
    requested_position: string; current_position: string; is_current_position: boolean;
    workflow_digest: string; flow: string;
  };
}
export interface RecordsView extends ReadViewBase {
  flow?: string;
  status?: Status;
  cast?: Cast;
  checkout?: CheckoutRoute;
  workflow_snapshot?: WorkflowSnapshot;
  publication_options?: PublicationOptions;
  read_view: {
    schema_version: 1; kind: 'records'; basis_version: number; quality: ReadViewQuality;
    workflow_digest?: string; flow?: string;
  };
}
export type ReadViewResult = ProjectTurnView | TaskTurnView;
export type OnlineReadViewResult = (ReadViewResult | RecordsView) & {
  workflow_protocol_version: 1;
  workflow_digest?: string;
  state_properties?: import('./workflow.js').StateProperties;
  publication_options?: PublicationOptions;
};
