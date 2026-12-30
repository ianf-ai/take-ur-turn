/** Transport-independent validation and exact-record projection. No IO or replay. */
import { ErrorCode, PROJECT_TASK_ID } from '../protocol/types.js';
import type { OnlineReadViewResult, ReadViewRequest } from '../protocol/read-view.js';
import type { PublicationGuidance } from '../protocol/publication-guidance.js';
import type { ReadTaskResult } from './store/artifacts.js';
import { StoreError } from './store/error.js';
import { projectPublicationGuidance, selectTurnView } from './read-view.js';

export class ReadViewError extends StoreError {
  constructor(code: 'VALIDATION_ERROR' | 'READ_VIEW_NOT_FOUND' | 'READ_VIEW_AMBIGUOUS' | 'READ_VIEW_UNAVAILABLE',
    readonly reason: string, message: string) { super(code, message); }
}
export function validateReadView(taskId: string, view: unknown, sinceVersion?: number): asserts view is ReadViewRequest {
  const invalid = (reason: string, message: string): never => { throw new ReadViewError(ErrorCode.VALIDATION_ERROR, reason, message); };
  if (sinceVersion !== undefined) invalid('VIEW_WITH_SINCE_VERSION', 'view and since_version are mutually exclusive');
  if (!view || typeof view !== 'object' || Array.isArray(view)) invalid('INVALID_VIEW', 'view must be an object');
  const value = view as Record<string, unknown>;
  if (value.kind === 'turn') {
    if (Object.keys(value).some(key => !['kind', 'position'].includes(key))) invalid('INVALID_VIEW', 'unexpected turn view field');
    if (taskId === PROJECT_TASK_ID) {
      if (value.position !== undefined) invalid('PROJECT_POSITION', 'project turn view must not have a position');
    } else if (typeof value.position !== 'string' || !value.position.trim()) {
      invalid('POSITION_REQUIRED', 'task turn view requires a nonempty position');
    }
  } else if (value.kind === 'records') {
    if (Object.keys(value).some(key => !['kind', 'versions'].includes(key)) || !Array.isArray(value.versions) ||
      value.versions.some(v => !Number.isSafeInteger(v) || v < 1)) invalid('INVALID_VERSIONS', 'versions must be an array of positive safe integers');
  } else invalid('INVALID_VIEW_KIND', 'view.kind must be turn or records');
}

export function recordsView(snapshot: ReadTaskResult, requested: number[], guidance: PublicationGuidance): OnlineReadViewResult {
  const selected = new Set(requested);
  for (const version of selected) {
    const matches = snapshot.versions.filter(r => r.version === version);
    if (!matches.length) throw new ReadViewError('READ_VIEW_NOT_FOUND', 'VERSION_NOT_FOUND', `record version not found: ${version}`);
    if (matches.length !== 1) throw new ReadViewError('READ_VIEW_AMBIGUOUS', 'AMBIGUOUS_VERSION', `record version is ambiguous: ${version}`);
  }
  // The scope-free project index supplies neutral summaries without selecting
  // any task position or opening other bodies. Task metadata stays authoritative.
  const index = selectTurnView({ scope: 'project', snapshot: { ...snapshot, task_id: PROJECT_TASK_ID },
    publication_guidance: { ...guidance, scope: 'project' } });
  const { publication_guidance: _canonical, ...metadata } = snapshot;
  return {
    ...metadata,
    workflow_protocol_version: 1,
    versions: [...snapshot.versions].filter(r => selected.has(r.version)).sort((a, b) => a.version - b.version),
    record_index: index.record_index.map(row => ({ ...row, content_ref: { version: row.version,
      visibility: selected.has(row.version) ? 'full' : 'index' } })),
    publication_guidance_view: projectPublicationGuidance(guidance, selected),
    quality: index.needs_context.length ? 'partial' : guidance.quality,
    needs_context: index.needs_context,
    read_view: { schema_version: 1, kind: 'records', basis_version: guidance.basis_version,
      quality: index.needs_context.length ? 'partial' : guidance.quality,
      ...(snapshot.workflow_digest ? { workflow_digest: snapshot.workflow_digest, flow: snapshot.flow } : {}) },
  };
}
