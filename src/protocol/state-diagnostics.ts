/** Optional HTTP-only, per-request measurements. Counts exclude project scope
 * except project_discovered and I/O totals. Bytes count successful body reads,
 * including malformed bodies, not stat/probe traffic or failed opens. */
export interface StateDiagnostics {
  version: 1;
  state_build_ms: number;
  store_build_ms: number;
  tasks_discovered: number;
  project_discovered: number;
  tasks_returned: number;
  tasks_degraded: number;
  /** Attempted per-task directory listings, including project, excluding tasks/. */
  task_dir_scans: number;
  distinct_workflow_digests: number;
  inline_tasks: number;
  ref_tasks: number;
  meta_files_read: number;
  meta_bytes_read: number;
  snapshot_files_read: number;
  snapshot_bytes_read: number;
  record_files_read: number;
  record_bytes_read: number;
  recovery_bytes_read: number;
  audit_bytes_read: number;
  snapshot_cache_hits: number;
}

export const STATE_DIAGNOSTIC_FIELDS = [
  'state_build_ms', 'store_build_ms', 'tasks_discovered', 'project_discovered',
  'tasks_returned', 'tasks_degraded', 'task_dir_scans', 'distinct_workflow_digests',
  'inline_tasks', 'ref_tasks', 'meta_files_read', 'meta_bytes_read',
  'snapshot_files_read', 'snapshot_bytes_read', 'record_files_read',
  'record_bytes_read', 'recovery_bytes_read', 'audit_bytes_read', 'snapshot_cache_hits',
] as const satisfies readonly (keyof StateDiagnostics)[];
