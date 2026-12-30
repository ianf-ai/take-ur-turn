import { STATE_DIAGNOSTIC_FIELDS, type StateDiagnostics } from '../protocol/state-diagnostics.js';

/** Explicitly passed down a single read. Never attached to a Store or IO owner. */
export class RequestMetrics {
  readonly values = Object.fromEntries([
    ['version', 1], ...STATE_DIAGNOSTIC_FIELDS.map(key => [key, 0]),
  ]) as unknown as StateDiagnostics;
  private readonly digests = new Set<string>();

  workflowDigest(digest: unknown): void {
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) return;
    this.digests.add(digest);
    this.values.distinct_workflow_digests = this.digests.size;
  }
}
