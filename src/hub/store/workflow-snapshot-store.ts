import { UNRECORDED_FLOW } from '../builtin-machine.js';
import type { RequestMetrics } from "../request-metrics.js";
/** Private content-addressed frozen objects. Only Store owns admission/mutation. */
import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { WorkflowSnapshot } from '../../protocol/workflow.js';
import { ErrorCode } from '../../protocol/types.js';
import { canonical, validateSnapshot } from '../workflow-snapshot.js';
import { StoreError, isErrnoException, requireValidCast, requireValidCheckout, type TaskMeta, type SnapshotRef } from './artifacts.js';

/** A scan deduplicates probes, including failures, without caching failures across scans. */
export type SnapshotRequest = Map<string, Promise<WorkflowSnapshot>>;
interface CachedObject { fingerprint: string; snapshot: WorkflowSnapshot; bytes: number }
const MAX_BYTES = 32 * 1024 * 1024;

export class WorkflowSnapshotStore {
  private readonly cache = new Map<string, CachedObject>();
  private bytes = 0;
  private readonly inflight = new Map<string, Promise<WorkflowSnapshot>>();
  constructor(private readonly root: string) {}

  private objectPath(digest: string): string {
    return path.join(this.root, 'workflow-snapshots', 'sha256', `${digest}.json`);
  }

  async put(value: WorkflowSnapshot): Promise<SnapshotRef> {
    const snapshot = validateSnapshot(value);
    const target = this.objectPath(snapshot.digest);
    await mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(snapshot, null, 2) + '\n', { flag: 'wx' });
      try { await link(temporary, target); }
      catch (error) { if (!isErrnoException(error, 'EEXIST')) throw error; }
      await unlink(temporary).catch(() => undefined);
      // Never trust EEXIST, nor overwrite a conflicting/corrupt object.
      const existing = await this.load(snapshot.digest, false);
      if (canonical(existing) !== canonical(snapshot)) throw new Error('existing object content differs');
    } catch (error) {
      throw new StoreError(ErrorCode.VALIDATION_ERROR, `cannot store workflow snapshot ${snapshot.digest}: ${(error as Error).message}`);
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
    return { storage_version: 1, digest: snapshot.digest };
  }

  /** Resolve only surviving frozen evidence; never load installation declarations. */
  async resolve(meta: Pick<TaskMeta, 'workflow_snapshot' | 'workflow_snapshot_ref' | 'flow' | 'cast' | 'checkout'>, request?: SnapshotRequest, validateFlow = true, metrics?: RequestMetrics): Promise<WorkflowSnapshot> {
    let snapshot: WorkflowSnapshot | undefined;
    if (meta.workflow_snapshot !== undefined) snapshot = validateSnapshot(meta.workflow_snapshot);
    if (meta.workflow_snapshot_ref !== undefined) {
      const ref = meta.workflow_snapshot_ref;
      if (!ref || ref.storage_version !== 1 || typeof ref.digest !== 'string' || !/^[a-f0-9]{64}$/.test(ref.digest)) {
        throw new StoreError(ErrorCode.VALIDATION_ERROR, 'workflow_snapshot_ref invalid');
      }
      let loading = request?.get(ref.digest);
      if (!loading) {
        loading = this.load(ref.digest, true, metrics);
        request?.set(ref.digest, loading);
      } else if (metrics) metrics.values.snapshot_cache_hits++;
      const referenced = await loading;
      if (snapshot && canonical(snapshot) !== canonical(referenced)) {
        throw new StoreError(ErrorCode.VALIDATION_ERROR, 'inline/ref workflow snapshots conflict');
      }
      snapshot = referenced;
    }
    if (!snapshot) throw new StoreError(ErrorCode.VALIDATION_ERROR,
      'workflow_snapshot missing; run tut workflow freeze-existing before resuming this task');
    if (validateFlow && (meta.flow ?? UNRECORDED_FLOW) !== snapshot.flow) throw new StoreError(ErrorCode.VALIDATION_ERROR, 'flow differs from frozen snapshot');
    requireValidCast(meta.cast, snapshot.roles.map(role => role.id));
    requireValidCheckout(meta.checkout);
    return snapshot;
  }

  private load(digest: string, cached = true, metrics?: RequestMetrics): Promise<WorkflowSnapshot> {
    if (!cached) return this.loadObject(digest, false, metrics);
    const shared = this.inflight.get(digest);
    if (shared) {
      if (metrics) metrics.values.snapshot_cache_hits++;
      return shared;
    }
    const loading = this.loadObject(digest, true, metrics);
    this.inflight.set(digest, loading);
    void loading.finally(() => {
      if (this.inflight.get(digest) === loading) this.inflight.delete(digest);
    }).catch(() => undefined);
    return loading;
  }

  private async loadObject(digest: string, cached: boolean, metrics?: RequestMetrics): Promise<WorkflowSnapshot> {
    const target = this.objectPath(digest);
    try {
      // Open even on warm hits: stale cache must not hide missing/unreadable objects.
      const entry = await lstat(target);
      if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('object is not a regular file');
      const file = await open(target, 'r');
      try {
        const info = await file.stat({ bigint: true });
        if (!info.isFile() || (info.mode & 0o444n) === 0n) throw new Error('object is not a readable regular file');
        const fingerprint = [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.mode].join(':');
        const old = this.cache.get(digest);
        if (cached && old?.fingerprint === fingerprint) {
          this.cache.delete(digest); this.cache.set(digest, old);
          if (metrics) metrics.values.snapshot_cache_hits++;
          return old.snapshot;
        }
        const raw = await file.readFile();
        if (metrics) { metrics.values.snapshot_files_read++; metrics.values.snapshot_bytes_read += raw.length; }
        const snapshot = validateSnapshot(JSON.parse(raw.toString('utf8')));
        if (snapshot.digest !== digest) throw new Error('object digest differs from reference');
        // Hard-link publication/temporary unlink can change ctime while the
        // immutable bytes are being validated by another task. Content inputs
        // must remain stable; retain the final ctime for subsequent probes.
        const after = await file.stat({ bigint: true });
        if ([after.dev, after.ino, after.size, after.mtimeNs, after.mode].join(':') !==
          [info.dev, info.ino, info.size, info.mtimeNs, info.mode].join(':')) throw new Error('object changed while reading');
        const finalFingerprint = [after.dev, after.ino, after.size, after.mtimeNs, after.ctimeNs, after.mode].join(':');
        const current = this.cache.get(digest);
        if (current) { this.cache.delete(digest); this.bytes -= current.bytes; }
        if (raw.length <= MAX_BYTES) {
          while (this.bytes + raw.length > MAX_BYTES) {
            const key = this.cache.keys().next().value!;
            this.bytes -= this.cache.get(key)!.bytes; this.cache.delete(key);
          }
          this.cache.set(digest, { fingerprint: finalFingerprint, snapshot, bytes: raw.length }); this.bytes += raw.length;
        }
        return snapshot;
      } finally { await file.close(); }
    } catch (error) {
      const old = this.cache.get(digest);
      if (old) { this.bytes -= old.bytes; this.cache.delete(digest); }
      throw new StoreError(ErrorCode.VALIDATION_ERROR, `workflow snapshot object ${target} invalid or unreadable: ${(error as Error).message}`);
    }
  }
}
