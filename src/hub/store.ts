import { MigrationAuditError, migrateWithAudit, type FreezeResult } from './store/migration-audit.js';
import { UNRECORDED_FLOW } from './builtin-machine.js';
import { performance } from "node:perf_hooks";
import type { RequestMetrics } from "./request-metrics.js";
import { WorkflowSnapshotStore, type SnapshotRequest } from './store/workflow-snapshot-store.js';
import { loadWorkflowSnapshot, snapshotCatalog } from './workflow-snapshot.js';
import { isDeepStrictEqual } from 'node:util';
import { type Dirent, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ErrorCode, PROJECT_TASK_ID, type ContextRecord, type Status } from "../protocol/types.js";
import { taskSpecWarning } from "../protocol/task-spec.js";
import { foldWithLint } from "./record-lint.js";
import { FOLD_MACHINE, publicationOptions } from "./publication-protocol.js";
import { initialCursor } from "./state-machine.js";
import {
  StoreError,
  type TaskMeta,
  type CreateTaskInput,
  type CreateTaskResult,
  type AppendInput,
  type AppendResult,
  type ReadTaskResult,
  type TaskListEntry,
  type TaskSnapshot,
  type RepairMetaInput,
  type RepairMetaResult,
  type RecoverRecordInput,
  type RecoverRecordResult,
  TASK_ID_PATTERN,
  LEGACY_TASK_ID_PATTERN,
  requireNonEmptyString,
  requireValidFlow,
  requireValidCast,
  requireValidCheckout,
  requireValidTaskId,
  slugify,
  shortSuffix,
  snapshotCarrier,
  recordFileName,
  recordFileVersion,
  maxRecordVersionOf,
  isErrnoException,
} from "./store/artifacts.js";
import { RecordIO, sweepTempFiles } from "./store/record-io.js";
import { FoldCache, cacheDerived, foldTokenOf } from "./store/fold-cache.js";
import { COMPILED_CATALOG } from './catalog-protocol.js';
import { initialRelations } from './record-relations.js';
import { publicationGuidance, projectGuidance } from './publication-guidance.js';
import type { ReadViewRequest, OnlineReadViewResult, TaskReadSnapshot } from '../protocol/read-view.js';
import { selectTurnView } from './read-view.js';
import { ReadViewError, recordsView, validateReadView } from './read-request.js';
import { resolveIntent } from './publish-intent.js';
import { IntentError, type PublishIntentInput, type ResolvedIntent } from '../protocol/publish-intent.js';
import { repairMeta, recoverRecord } from "./store/recovery.js";
import {
  disposeTask,
  prunedTaskIds,
  pruneEvents,
  type PruneEvent,
  type PruneTaskInput,
  type PruneTaskResult
} from "./store/prune.js";

export type { PruneTaskInput, PruneTaskResult } from "./store/prune.js";

export {
  StoreError,
  LEGACY_TASK_ID_PATTERN,
  recordFileVersion,
  validateRecordArtifact,
  validateMetaArtifact,
} from "./store/artifacts.js";
export type {
  CreateTaskInput,
  CreateTaskResult,
  AppendInput,
  AppendResult,
  ReadTaskResult,
  TaskListEntry,
  TaskSnapshot,
  RecoveryEntry,
  RepairMetaInput,
  RepairMetaResult,
  RecoverRecordInput,
  RecoverRecordResult,
} from "./store/artifacts.js";

/**
 * package.json version of the running build, stamped as `tut_version` onto
 * every record this store appends (one write door, both
 * serve and CLI land here). Resolved lazily, once per process, relative to
 * the compiled module (dist/hub/../../package.json; repo root under vitest).
 * Undefined (field omitted) when the manifest is missing or unreadable —
 * an honest gap, never a fabricated value. Dev-branch caveat: one manifest
 * version covers uncommitted changes, so it approximates the build identity.
 */
let buildTutVersion: string | undefined;

let buildTutVersionResolved = false;

function tutVersionOfBuild(): string | undefined {
  if (!buildTutVersionResolved) {
    buildTutVersionResolved = true;
    try {
      const manifestPath = fileURLToPath(new URL("../../package.json", import.meta.url));
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { version?: unknown };
      if (typeof manifest.version === "string" && manifest.version.length > 0) {
        buildTutVersion = manifest.version;
      }
    } catch {
      // manifest not found / unreadable → omit the field, never block the append
    }
  }
  return buildTutVersion;
}

function legacyReplayFacts(state: ReturnType<typeof foldWithLint>, count: number) {
  return {
    status: state.status,
    warnings: state.warnings,
    waiting_for: state.waiting_for,
    round_count: state.round_count,
    pending_since: state.pending_since,
    current_round_started_at: state.current_round_started_at,
    count,
  };
}

/**
 * Sole public storage API and mutation queue owner. Internal modules perform
 * artifact validation, file operations, cached folds and queued recovery work.
 */
export class Store {
  readonly root: string;

  /** Construction-time best-effort temp sweep (disabled for read-only stores). */
  readonly whenSwept: Promise<void>;

  /** Global tail for slug allocation and shared prune-manifest mutations. */
  private globalTail: Promise<void> = Promise.resolve();
  /** Per-task mutation tails shared by append, repair, recovery and prune. */
  private taskTails = new Map<string, Promise<void>>();
  private readonly snapshots: WorkflowSnapshotStore;
  private readonly io: RecordIO;
  private readonly foldCache: FoldCache;
  private readonly readOnly: boolean;
  private readonly pruningTasks = new Set<string>();
  private readonly pruneEpochs = new Map<string, number>();
  private pruneEpoch = 0;
  private readonly activePruneIntents = new Map<string, string>();
  /** Diagnostics only: failed reads are still retried on every scan. */
  private readonly degradedWarnings = new Map<string, string>();
  private readonly migrationFailures = new Map<string, string>();

  constructor(root: string = ".context-hub", options: { readOnly?: boolean } = {}) {
    this.root = root;
    this.readOnly = options.readOnly === true;
    this.io = new RecordIO(root);
    this.snapshots = new WorkflowSnapshotStore(root);
    this.foldCache = new FoldCache(this.io);
    this.whenSwept = options.readOnly ? Promise.resolve() : sweepTempFiles(this.io.tasksDir());
  }

  /** Called before opening the listener; already-frozen tasks are never changed. */
  async migrateLegacyTasks(): Promise<FreezeResult> {
    return this.enqueue(null, async () => {
      const result = await migrateWithAudit(this.root, this.io,
        prepare => this.freezeExistingWithPreparation(prepare),
        id => this.inspectWorkflowSnapshot(id), input => this.append(PROJECT_TASK_ID, input),
        frozen => {
          this.migrationFailures.clear();
          if (frozen.upgrading) for (const item of frozen.failed) this.migrationFailures.set(item.task_id, item.reason);
        });
      return result;
    });
  }

  /** A broken audit is a startup blocker only when valid legacy metadata needs freezing. */
  async hasUnfrozenTasks(): Promise<boolean> {
    let entries: Dirent[];
    try { entries = await this.io.taskEntries(); }
    catch (error) { if (isErrnoException(error, 'ENOENT')) return false; throw error; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === PROJECT_TASK_ID || !LEGACY_TASK_ID_PATTERN.test(entry.name)) continue;
      let meta: TaskMeta | null;
      try { meta = await this.io.readMeta(entry.name); }
      catch { continue; } // Unreadable task metadata is storage damage, not evidence of a legacy task.
      if (meta && meta.workflow_snapshot === undefined && meta.workflow_snapshot_ref === undefined) return true;
    }
    return false;
  }

  /** Fixed packaged baseline, never current user files. Also used at startup. */
  async freezeExisting(): Promise<FreezeResult> {
    return this.freezeExistingWithPreparation();
  }

  private async freezeExistingWithPreparation(prepare?: (id: string, digest: string) => Promise<void>): Promise<FreezeResult> {
    const result: FreezeResult = { frozen: [], skipped: [], failed: [] };
    let entries: Dirent[];
    try {
      entries = await this.io.taskEntries();
    } catch (error) {
      if (isErrnoException(error, 'ENOENT')) return result;
      throw error;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const id = entry.name;
      if (!entry.isDirectory() || id === PROJECT_TASK_ID || !LEGACY_TASK_ID_PATTERN.test(id)) continue;
      try {
        await this.enqueue(id, async () => {
          const meta = await this.io.readMeta(id);
          if (!meta) throw new Error('missing meta');
          if (meta.workflow_snapshot !== undefined || meta.workflow_snapshot_ref !== undefined) {
            await this.snapshots.resolve(meta);
            this.migrationFailures.delete(id);
            result.skipped.push(id);
            return;
          }
          if (prepare) result.upgrading = true;
          const records = await this.io.readRecords(id);
          const flow = meta.flow ?? UNRECORDED_FLOW;
          const snapshot = await loadWorkflowSnapshot(this.root, undefined, flow, true);
          const before = foldWithLint(initialCursor(flow), records, flow, meta.description);
          const after = foldWithLint(initialCursor(flow, snapshot), records, flow, meta.description, snapshot);
          const beforeFacts = legacyReplayFacts(before, records.length);
          const afterFacts = legacyReplayFacts(after, records.length);
          if (!isDeepStrictEqual(beforeFacts, afterFacts)) {
            throw new Error('legacy freeze replay differs; metadata unchanged');
          }
          const ref = await this.snapshots.put(snapshot);
          await prepare?.(id, ref.digest);
          await this.io.writeMeta(id, { ...meta, workflow_snapshot_ref: ref });
          this.foldCache.delete(id);
          this.migrationFailures.delete(id);
          result.frozen.push(id);
        });
      } catch (error) {
        if (error instanceof MigrationAuditError) throw error;
        result.failed.push({ task_id: id, reason: (error as Error).message });
      }
    }
    return result;
  }

  /** Read-only frozen-object inspection; no migration or declaration fallback. */
  async inspectWorkflowSnapshot(taskId: string): Promise<import('../protocol/workflow.js').WorkflowSnapshot | undefined> {
    requireValidTaskId(taskId);
    const meta = await this.io.readMeta(taskId);
    if (!meta) throw new StoreError(ErrorCode.TASK_NOT_FOUND, `task not found: ${taskId}`);
    if (taskId === PROJECT_TASK_ID) return undefined;
    return structuredClone(await this.snapshots.resolve(meta));
  }

  /** Explicit carrier conversion. No records, task clocks or versions are changed. */
  async relocateSnapshots(input: { to: 'refs' | 'inline'; task_id?: string; dry_run?: boolean }): Promise<{
    converted: { task_id: string; before_bytes: number; after_bytes: number }[];
    skipped: string[]; failed: { task_id: string; reason: string }[];
  }> {
    if (!input || !['refs', 'inline'].includes(input.to) ||
      Object.keys(input).some(key => !['to', 'task_id', 'dry_run'].includes(key)) ||
      (input.dry_run !== undefined && typeof input.dry_run !== 'boolean'))
      throw new StoreError(ErrorCode.VALIDATION_ERROR, 'expected {to: refs|inline, task_id?, dry_run?}');
    if (input.task_id !== undefined) { requireNonEmptyString(input.task_id, 'task_id'); requireValidTaskId(input.task_id); }
    if (this.readOnly && !input.dry_run) throw new StoreError(ErrorCode.VALIDATION_ERROR, 'store is read-only');
    const result: Awaited<ReturnType<Store['relocateSnapshots']>> = { converted: [], skipped: [], failed: [] };
    let ids: string[];
    if (input.task_id !== undefined) ids = [input.task_id];
    else {
      try { ids = (await this.io.taskEntries()).filter(e => e.isDirectory() && LEGACY_TASK_ID_PATTERN.test(e.name)).map(e => e.name); }
      catch (error) { if (isErrnoException(error, 'ENOENT')) return result; throw error; }
    }
    for (const id of ids.sort()) {
      try {
        const operation = async () => {
          if (id === PROJECT_TASK_ID) { result.skipped.push(id); return; }
          const meta = await this.io.readMeta(id);
          if (!meta) throw new StoreError(ErrorCode.TASK_NOT_FOUND, `missing meta: ${id}`);
          const snapshot = await this.snapshots.resolve(meta);
          if (input.to === 'refs' ? meta.workflow_snapshot === undefined : meta.workflow_snapshot_ref === undefined) {
            result.skipped.push(id); return;
          }
          const before = await this.io.readBytes(this.io.metaPath(id));
          if (input.to === 'refs' && !input.dry_run) await this.snapshots.put(snapshot);
          const next = snapshotCarrier(meta, snapshot, input.to);
          const after = Buffer.byteLength(JSON.stringify(next, null, 2) + '\n');
          if (!input.dry_run) await this.io.writeMeta(id, next);
          result.converted.push({ task_id: id, before_bytes: before.length, after_bytes: after });
        };
        // Read-only previews still serialize with this Store's mutations.
        if (this.readOnly) await operation(); else await this.enqueue(id, operation);
      } catch (error) { result.failed.push({ task_id: id, reason: (error as Error).message }); }
    }
    return result;
  }

  /** Usage audit sidecar, through the Store boundary; never repairs or writes. */
  async readUsage(taskId: string): Promise<unknown | null> {
    return this.io.readUsage(taskId);
  }

  /** Raw usage sidecar for HTTP readers; preserve every byte, without aggregation. */
  async readUsageRaw(taskId: string): Promise<Buffer> {
    return this.io.readUsageRaw(taskId);
  }

  /** Manifest identities for /state; read-only and independent of task discovery. */
  async readPrunedTaskIds(): Promise<string[]> {
    return [...await prunedTaskIds(this.io)].sort();
  }

  async readPruneEvents(metrics?: RequestMetrics): Promise<PruneEvent[]> {
    return (await pruneEvents(this.io, metrics)).map(event => ({
      ...event,
      ...(this.activePruneIntents.get(event.task_id) === event.event_id ? { in_progress: true } : {}),
    }));
  }

  /** Validate recovery inputs, then rebuild within the same queue as append. */
  async repairMeta(taskId: string, input: RepairMetaInput): Promise<RepairMetaResult> {
    return repairMeta(this.io, this.foldCache, taskId, input, meta => this.snapshots.resolve(meta, undefined, false), (operation) => this.enqueue(taskId, operation));
  }

  /** Register recovery within the same queue as append and metadata repair. */
  async recoverRecord(taskId: string, input: RecoverRecordInput): Promise<RecoverRecordResult> {
    return recoverRecord(this.io, taskId, input, (operation) => this.enqueue(taskId, operation));
  }

  /** Human-authorized closed-task disposal; never exposed as a worker MCP tool. */
  async pruneTask(taskId: string, input: PruneTaskInput): Promise<PruneTaskResult> {
    requireNonEmptyString(taskId, "task_id");
    requireValidTaskId(taskId, LEGACY_TASK_ID_PATTERN);
    const by = requireNonEmptyString(input?.by, "by");
    const reason = requireNonEmptyString(input?.reason, "reason");
    if (taskId === PROJECT_TASK_ID) {
      throw new StoreError(ErrorCode.VALIDATION_ERROR,
        "project scope cannot be pruned; only closed tasks are eligible");
    }
    const archive = input?.archive !== undefined ? requireNonEmptyString(input.archive, "archive") : undefined;
    if (archive !== undefined && !path.isAbsolute(archive)) {
      throw new StoreError(ErrorCode.VALIDATION_ERROR, "archive must be an absolute directory path");
    }
    // Global admission serializes the shared manifest and slug allocation;
    // the task queue also excludes append and recovery throughout the copy.
    return this.enqueue(null, () => this.enqueue(taskId, async () => {
      this.foldCache.delete(taskId); // eligibility must replay actual records, not cached metadata
      const task = await this.readTask(taskId);
      if (task.state_properties?.absorbing !== true) {
        throw new StoreError(ErrorCode.VALIDATION_ERROR,
          `task ${taskId} is ${task.status}; only closed tasks can be pruned — finish the task first, ` +
          `then use tut decide ${taskId} --decision close --by <name> --reason <reason> with human authorization`);
      }
      try {
        const result = await disposeTask(this.io, taskId, { by, reason, ...(archive !== undefined ? { archive } : {}) },
          () => {
            this.pruneEpochs.set(taskId, ++this.pruneEpoch);
            this.pruningTasks.add(taskId);
          }, id => { this.activePruneIntents.set(taskId, id); }, task.workflow_snapshot);
        this.foldCache.delete(taskId);
        return result;
      } finally {
        this.pruningTasks.delete(taskId);
        this.activePruneIntents.delete(taskId);
      }
    }));
  }

  /** Create a task: writes meta.json only — no record, version 0. */
  async createTask(input: CreateTaskInput): Promise<CreateTaskResult> {
    const title = requireNonEmptyString(input?.title, "title");
    const description = requireNonEmptyString(input?.description, "description");
    const creator = requireNonEmptyString(input?.creator, "creator");
    const role = requireNonEmptyString(input?.role, "role");
    const snapshot = await loadWorkflowSnapshot(this.root, input?.workflow, input?.flow);
    const flow = snapshot.flow;
    const compiled = snapshotCatalog(snapshot);
    const cast = requireValidCast(input?.cast, snapshot.roles.map(role => role.id));
    const checkout = requireValidCheckout(input?.checkout);

    return this.enqueue(null, async () => {
      const taskId = await this.uniqueSlug(slugify(title));
      requireValidTaskId(taskId, TASK_ID_PATTERN);
      await this.io.ensureTaskDir(taskId);
      const now = new Date().toISOString();
      const meta: TaskMeta = {
        workflow_snapshot_ref: await this.snapshots.put(snapshot),
        task_id: taskId,
        title,
        description,
        creator,
        role,
        ...(input.flow !== undefined ? { flow } : {}), // absent = full; key stays out for default creates
        ...(cast !== undefined ? { cast } : {}), // absent = default lineup; key stays out for default creates
        ...(checkout !== undefined ? { checkout } : {}), // absent = current; key stays out for old creates
        created_at: now,
        updated_at: now,
        version: 0,
      };
      const seeded = foldWithLint(initialCursor(flow, snapshot), [], flow, description, snapshot);
      cacheDerived(meta, seeded);
      // Seed the fold cache: a fresh task's directory holds no
      // fold-relevant names, so the empty token matches the first reader.
      this.foldCache.set(
        taskId,
        {
          token: "",
          specKey: JSON.stringify([taskId, snapshot.digest, flow, description]),
          cursor: seeded,
          probeMaxVersion: 0,
          relations: initialRelations(compiled, flow),
        }
      );
      await this.io.writeMeta(taskId, meta);
      const warning = [taskSpecWarning(description), ...seeded.warnings.map(warning => warning.message)]
        .filter(Boolean).join("\n") || undefined;
      return {
        task_id: taskId,
        workflow_digest: snapshot.digest,
        state_properties: structuredClone(snapshot.states[flow]![seeded.status]!),
        status: seeded.status,
        version: 0 as const,
        ...(warning ? { warning } : {}),
        ...(seeded.warnings.length
          ? { needs_attention: true, warnings: structuredClone(seeded.warnings) }
          : {})
      };
    });
  }

  /**
   * Append a record. Validates task existence and summary/body only — verdict and
   * everything else is never a rejection reason (write-free principle). Project scope
   * ("project") is created on first append and carries no status semantics.
   */
  async append(taskId: string, input: AppendInput): Promise<AppendResult> {
    requireNonEmptyString(taskId, "task_id");
    requireValidTaskId(taskId);
    requireNonEmptyString(input?.role, "role");
    requireNonEmptyString(input?.content_type, "content_type");
    if (input?.payload === null || typeof input?.payload !== "object") {
      throw new StoreError(ErrorCode.VALIDATION_ERROR, "payload must be an object");
    }
    requireNonEmptyString(input.payload.summary, "payload.summary");
    requireNonEmptyString(input.payload.body, "payload.body");
    if (
      input?.expected_version !== undefined &&
      (typeof input.expected_version !== "number" || !Number.isInteger(input.expected_version) ||
        input.expected_version < 0)
    ) {
      throw new StoreError(ErrorCode.VALIDATION_ERROR, "expected_version must be a non-negative integer");
    }

    return this.enqueue(taskId, () => this.appendLocked(taskId, input));
  }

  /** Caller owns the task mutation queue. Never enqueue recursively. */
  private async appendLocked(taskId: string, input: AppendInput): Promise<AppendResult> {
    const isProject = taskId === PROJECT_TASK_ID;
    let meta = await this.io.readMeta(taskId);
    if (!meta) {
      if (!isProject) {
        throw new StoreError(ErrorCode.TASK_NOT_FOUND, `task not found: ${taskId}`);
      }
      // Project scope lifecycle: no create, auto-create dir+meta on first append.
      await this.io.ensureTaskDir(taskId);
      const now = new Date().toISOString();
      meta = {
        task_id: taskId,
        title: PROJECT_TASK_ID,
        created_at: now,
        updated_at: now,
        version: 0,
      };
      await this.io.writeMeta(taskId, meta);
    }

    const snapshot = isProject ? undefined : await this.snapshots.resolve(meta);
    if (input.expected_version !== undefined && input.expected_version !== meta.version) {
      throw new StoreError(
        ErrorCode.VERSION_CONFLICT,
        `expected_version ${input.expected_version} does not match current version ${meta.version}`,
      );
    }
    // Crash-window reconciliation: a crash between writing the record
    // file and updating meta leaves meta.version stale; deriving the next
    // version from max(meta.version, max on-disk record version) heals the
    // staleness so the orphan record is never overwritten (append-only).
    const names = await this.io.taskDirNames(taskId);
    const newVersion = Math.max(meta.version, maxRecordVersionOf(names)) + 1;
    const timestamp = new Date().toISOString();

    const record: ContextRecord = {
      version: newVersion,
      task_id: taskId,
      role: input.role,
      content_type: input.content_type,
      timestamp,
      payload: input.payload,
    };
    if (input.agent !== undefined) record.agent = input.agent;
    if (input.model !== undefined) record.model = input.model;
    const tutVersion = tutVersionOfBuild();
    if (tutVersion !== undefined) record.tut_version = tutVersion;

    // PRE-WRITE fold: fold the on-disk sequence and derive the
    // post-append state BEFORE any byte lands. A corrupt existing record
    // (or anything else the fold needs) fails HERE — nothing is written, the
    // caller gets an honest error, and a retry cannot leak orphan record
    // files. Previously derive ran AFTER the record landed, so a corrupt
    // sibling record made every publish error while still appending a new
    // file per attempt: a permanently bricked task that leaked orphans.
    // The fold of the existing sequence is cache-aware — on a
    // warm cache this costs zero record-file reads regardless of sequence
    // length (the readdir above already produced the invalidation token);
    // a cold cache reads the sequence once and seeds the cursor.
    let derived: ReturnType<typeof foldWithLint> | null = null;
    if (!isProject) {
      // Hand-corrupted meta (non-string description) must not turn every
      // later publish into a pre-write TypeError: no string, no baseline.
      const description = typeof meta.description === "string" ? meta.description : undefined;
      // VALIDATION_ERROR on unrecovered corruption → nothing lands.
      const cursor = await this.foldCache.foldCursorFor(
        taskId, meta.flow ?? UNRECORDED_FLOW, description, names, new Map(), snapshot,
      );
      derived = foldWithLint(cursor, [record], meta.flow ?? UNRECORDED_FLOW, description, snapshot);
    }

    const fileName = recordFileName(newVersion, input.content_type);
    await this.io.writeRecordExclusive(taskId, fileName, JSON.stringify(record, null, 2) + "\n");

    // The record has LANDED (link succeeded) — from here on this append can
    // never reject the write it already persisted (an error after
    // a landed write is the brick shape). Post-write bookkeeping failures
    // degrade honestly: return the landed version with needs_attention + a
    // stderr warning. The crash-window reconciliation above already heals a
    // stale meta on the next append, so meta staleness is not lost data.
    meta.version = newVersion;
    meta.updated_at = timestamp;
    try {
      if (isProject) {
        // No status semantics for project scope — strip any stale derived cache fields.
        delete meta.status;
        delete meta.waiting_for;
        delete meta.needs_attention;
        delete meta.warnings;
        // Project fold cache: probe-only (cursor null), token extended by
        // the name this append just landed (the record is by construction
        // well-formed — it passed the append door's own validation).
        this.foldCache.rememberFoldToken(taskId, names, fileName);
      } else {
        cacheDerived(meta, derived);
        if (derived !== null) {
          // Advance the fold cache across this landed record: same names
          // plus the new file, cursor = the fold this append already
          // computed. A post-bookkeeping failure path below skips this —
          // the cache then simply re-derives from the token on next read.
          this.foldCache.set(
            taskId,
            {
              token: foldTokenOf([...names, fileName]),
              cursor: derived,
              specKey: JSON.stringify([taskId, snapshot?.digest, meta.flow ?? UNRECORDED_FLOW, meta.description ?? ""]),
              probeMaxVersion: derived.prevVersion,
            },
            { names, record, flow: meta.flow ?? UNRECORDED_FLOW, ...(snapshot ? { snapshot } : {}) }
          );
        }
      }
      await this.io.writeMeta(taskId, meta);
    } catch (e) {
      process.stderr.write(
        `tut: warning: ${taskId} v${newVersion} landed but post-write bookkeeping failed (${(e as Error).message}); ` +
        `returning the landed version with needs_attention\n`,
      );
      return {
        task_id: taskId,
        version: newVersion,
        needs_attention: true,
        ...(snapshot && derived
          ? {
            workflow_digest: snapshot.digest,
            state_properties: structuredClone(snapshot.states[snapshot.flow]![derived.status]!)
          }
          : {})
      };
    }

    if (isProject) return { task_id: taskId, version: newVersion };
    const result: AppendResult = { task_id: taskId, version: newVersion };
    if (derived) {
      result.workflow_digest = snapshot!.digest;
      result.state_properties = structuredClone(snapshot!.states[snapshot!.flow]![derived.status]!);
      result.status = derived.status;
      result.needs_attention = derived.needs_attention;
      if (derived.warnings.length > 0) result.warnings = structuredClone(derived.warnings);
    }
    return result;
  }

  /** Resolve against the authoritative log and append in one indivisible queue turn. */
  async publishIntent(request: PublishIntentInput): Promise<AppendResult & { resolved: ResolvedIntent }> {
    try {
      requireNonEmptyString(request?.task_id, 'task_id');
      requireValidTaskId(request.task_id);
    } catch (error) {
      throw new IntentError({
        code: request?.task_id ? 'INPUT_CONFLICT' : 'MISSING_INPUTS',
        reason: (error as Error).message,
        field: 'task_id',
        observed_version: 0,
        catalog_version: COMPILED_CATALOG.catalog_version,
        candidates: []
      });
    }
    const taskId = request.task_id;
    return this.enqueue(taskId, async () => {
      let compiled = COMPILED_CATALOG;
      let candidates: import('../protocol/publication-guidance.js').GuidanceAction[] = [];
      const fail = (
        code: 'NOT_APPLICABLE' | 'VERSION_CONFLICT' | 'RELATION_UNKNOWN' | 'MISSING_INPUTS',
        reason: string,
        version: number,
        field?: string,
      ): never => {
        throw new IntentError({
          code,
          reason,
          ...(field ? { field } : {}),
          observed_version: version,
          catalog_version: compiled.catalog_version,
          candidates
        });
      };
      if (taskId === PROJECT_TASK_ID) fail('NOT_APPLICABLE', 'project 不支持任务意图，请用显式说明记录。', 0, 'task_id');
      const meta = await this.io.readMeta(taskId);
      if (!meta) throw new StoreError(ErrorCode.TASK_NOT_FOUND, `task not found: ${taskId}`);
      const snapshot = await this.snapshots.resolve(meta);
      const names = await this.io.taskDirNames(taskId);
      const derived = await this.foldCache.derivedFor(
        taskId, meta.flow, meta.description, names, new Map(), snapshot,
      );
      compiled = snapshotCatalog(snapshot);
      const relations = derived?.projection.relations;
      if (relations && derived && typeof request.role === 'string') {
        candidates = publicationGuidance(compiled, relations, derived.warnings).by_role[request.role]?.actions ?? [];
      }
      const actualVersion = Math.max(maxRecordVersionOf(names), relations?.basis_version ?? 0);
      if (Number.isInteger(request.expected_version) &&
        (request.expected_version !== actualVersion || meta.version > actualVersion))
        fail('VERSION_CONFLICT', '任务真实末版已变化或元数据超前，请重新 read；不会自动重试。', actualVersion, 'expected_version');
      if (!relations || !derived) {
        return fail('RELATION_UNKNOWN', derived?.projection.relationError ?? '回应关系投影不可用。', actualVersion);
      }
      const resolution = resolveIntent(compiled, { relations, warnings: derived.warnings }, request);
      const cursor = await this.foldCache.foldCursorFor(
        taskId, meta.flow ?? UNRECORDED_FLOW, meta.description, names, new Map(), snapshot,
      );
      const record: ContextRecord = {
        ...resolution.input,
        task_id: taskId,
        timestamp: new Date().toISOString(),
        version: actualVersion + 1
      };
      const preview = foldWithLint(cursor, [record], meta.flow ?? UNRECORDED_FLOW, meta.description, snapshot);
      const newWarnings = preview.warnings.filter(warning => warning.version === record.version);
      const selected = candidates.filter(action => resolution.resolved.targets.includes(action.id));
      const unfulfilledRepairs = selected.filter(action => {
        const repair = action.repair;
        return repair &&
          preview.warnings.some(warning => warning.code === repair.code && warning.version === repair.version);
      });
      if (newWarnings.length || unfulfilledRepairs.length) {
        throw new IntentError({
          code: 'MISSING_INPUTS',
          reason: newWarnings.length ? '组装记录未满足现有诊断所要求的材料。' : '诊断补充未满足所选修复条件。',
          field: 'fields',
          observed_version: actualVersion,
          catalog_version: compiled.catalog_version,
          candidates: selected,
          missing_inputs: newWarnings.map(warning => warning.location?.field ?? warning.code)
        });
      }
      const result = await this.appendLocked(taskId, resolution.input);
      return { ...result, resolved: resolution.resolved };
    });
  }

  /** Read a task: full records (filtered by sinceVersion) plus derived status.
   * With since_version set, record files whose NAME carries a
   * lower version are never opened — the response filter and the audit
   * order (ascending version) are unchanged. The derived status folds the
   * full sequence via the per-task cache: a warm cache supplies
   * the cursor without reading old files; a cold cache folds the whole
   * sequence once (the status is derived, never trusted from meta.json). */
  async readTask(taskId: string, sinceVersion: number | undefined, view: ReadViewRequest): Promise<OnlineReadViewResult>;
  async readTask(taskId: string, sinceVersion?: number): Promise<ReadTaskResult>;
  async readTask(taskId: string, sinceVersion?: number, view?: ReadViewRequest): Promise<ReadTaskResult | OnlineReadViewResult> {
    requireNonEmptyString(taskId, "task_id");
    requireValidTaskId(taskId);
    if (view !== undefined) validateReadView(taskId, view, sinceVersion);
    if (
      sinceVersion !== undefined &&
      (typeof sinceVersion !== "number" || !Number.isInteger(sinceVersion) ||
        sinceVersion < 0)
    ) {
      throw new StoreError(ErrorCode.VALIDATION_ERROR, "since_version must be a non-negative integer");
    }
    const meta = await this.io.readMeta(taskId);
    if (!meta) throw new StoreError(ErrorCode.TASK_NOT_FOUND, `task not found: ${taskId}`);

    if (view !== undefined && taskId !== PROJECT_TASK_ID && meta.workflow_snapshot === undefined && meta.workflow_snapshot_ref === undefined) {
      let damage = this.migrationFailures.get(taskId);
      try { await this.io.readRecords(taskId); }
      catch (error) { damage = (error as Error).message; }
      throw new ReadViewError('READ_VIEW_UNAVAILABLE', 'WORKFLOW_SNAPSHOT_MISSING', damage
        ? `automatic legacy migration failed: ${damage}; see project migration audit; use tut recover-record ${taskId} or tut repair-meta ${taskId}, then tut workflow freeze-existing`
        : 'task workflow_snapshot missing; inspect project migration audit and tut doctor before tut workflow freeze-existing');
    }

    const names = await this.io.taskDirNames(taskId);
    // Name-prefix skip: only open files whose version ≥ since_version.
    const readable = names.filter((name) => {
      const version = recordFileVersion(name);
      return version !== null && (sinceVersion === undefined || version >= sinceVersion);
    });
    // Read paired with the REAL file name — the fold below reuses exactly
    // these records keyed by that name (never synthesize a
    // name back from content; a legal alias name would mis-attribute).
    const readPaired = await this.io.readNamedRecordsPaired(taskId, readable);
    const records = readPaired.map(pair => pair.record);
    const versions = sinceVersion === undefined
      ? records
      : records.filter(record => record.version >= sinceVersion);
    const result: ReadTaskResult = { task_id: taskId, title: meta.title, versions };
    let relations: import('./record-relations.js').RelationsCursor | undefined;
    if (meta.description !== undefined) result.description = meta.description;
    if (taskId !== PROJECT_TASK_ID) {
      const snapshot = await this.snapshots.resolve(meta);
      const compiled = snapshotCatalog(snapshot);
      result.workflow_snapshot = structuredClone(snapshot);
      result.workflow_digest = snapshot.digest;
      result.flow = snapshot.flow; // deferred registration item: always present, normalized
      if (meta.cast !== undefined) result.cast = meta.cast;
      if (meta.checkout !== undefined) result.checkout = meta.checkout;
      const derived = await this.foldCache.derivedFor(
        taskId,
        meta.flow,
        meta.description,
        names,
        new Map(readPaired.map(pair => [pair.name, pair.record])),
        snapshot
      );
      if (derived) {
        result.state_properties = structuredClone(snapshot.states[snapshot.flow]![derived.status]!);
        result.status = derived.status;
        result.publication_options = publicationOptions(
          {
            ...compiled.machine, roles: compiled.catalog.roles.map(role => role.id),
          } as import("./publication-protocol.js").ProtocolMachine,
          { flow: result.flow, status: derived.status }
        );
        const projection = derived.projection;
        relations = projection.relations;
        if (projection.relations) {
          result.publication_guidance = publicationGuidance(compiled, projection.relations, derived.warnings);
        } else {
          result.publication_guidance = publicationGuidance(
            compiled,
            {
              ...initialRelations(compiled, result.flow),
              status: derived.status,
              basis_version: maxRecordVersionOf(names)
            },
            derived.warnings
          );
          result.publication_guidance.quality = 'unavailable';
          result.publication_guidance.by_role = {};
          result.publication_guidance.field_definitions = {};
          result.publication_guidance.diagnostics.push({
            code: 'PROJECTION_UNAVAILABLE',
            explanation: projection.relationError ?? '回应关系投影不可用，请按完整日志处理。'
          });
        }
      }
    } else result.publication_guidance = projectGuidance(COMPILED_CATALOG, maxRecordVersionOf(names));
    if (result.publication_guidance) result.publication_guidance = structuredClone(result.publication_guidance);
    if (result.publication_options) result.publication_options = structuredClone(result.publication_options);
    if (view !== undefined) {
      const guidance = result.publication_guidance;
      if (!guidance) throw new ReadViewError('READ_VIEW_UNAVAILABLE', 'GUIDANCE_UNAVAILABLE', 'complete guidance snapshot unavailable');
      if (view.kind === 'records') return recordsView(result, view.versions, guidance);
      if (taskId === PROJECT_TASK_ID) return {
        ...selectTurnView({ scope: 'project', snapshot: result, publication_guidance: guidance }),
        workflow_protocol_version: 1,
      };
      const snapshot = result.workflow_snapshot!;
      const position = snapshot.catalog.positions.find(p => p.flow === snapshot.flow && p.position === view.position);
      if (!position || !['work', 'review'].includes(position.node.kind)) {
        throw new ReadViewError('READ_VIEW_NOT_FOUND', 'POSITION_NOT_FOUND', `work or review position not found in frozen flow: ${view.position}`);
      }
      if (!relations) throw new ReadViewError('READ_VIEW_UNAVAILABLE', 'RELATIONS_UNAVAILABLE', 'complete relation snapshot unavailable');
      return {
        ...selectTurnView({ scope: 'task', snapshot: result as TaskReadSnapshot, position: view.position!,
          relations, publication_guidance: guidance }),
        workflow_protocol_version: 1, workflow_digest: snapshot.digest,
        ...(result.state_properties ? { state_properties: result.state_properties } : {}),
      };
    }
    return { ...result, workflow_protocol_version: 1 };
  }

  /**
   * List tasks by scanning tasks/ directories — no index.json to maintain.
   * Project scope is included with scope: "project" and no status; the status
   * filter skips project scope and non-matching tasks. Storage-corrupted
   * tasks (unreadable/unparseable meta or records) are skipped here — the
   * degraded-visible surface is snapshotTasks.
   */
  async listTasks(status?: Status): Promise<TaskListEntry[]> {
    const { tasks } = await this.collectTasks();
    if (status === undefined) return tasks;
    return tasks.filter(
      (entry) => entry.scope === "project" ? false : entry.status === status,
    );
  }

  /**
   * /state build: foldable task entries PLUS the degraded
   * list — tasks whose meta or record files failed to read/parse never
   * silently disappear from the state surface. Degraded collects storage-level
   * damage only (meta corrupt/missing, records unreadable/unparseable with no
   * valid recovery registration): a task that folds — even with warnings /
   * needs_attention — is a normal entry: out-of-sequence records produce
   * workflow warnings, not storage damage. A vanished directory is invisible to
   * this scan by construction (discovery is directory-only); consumers detect
   * disappearance by diffing tasks∪degraded against their previous snapshot.
   */
  async snapshotTasks(metrics?: RequestMetrics): Promise<TaskSnapshot> {
    return this.collectTasks(metrics);
  }

  /** Couple task presence to its audit view even if pruning finishes after
   * collectTasks has already emitted a closed entry into its local result. */
  async snapshotTaskState(metrics?: RequestMetrics): Promise<TaskSnapshot & { prune_events: PruneEvent[] }> {
    const started = performance.now();
    const epoch = this.pruneEpoch;
    const snapshot = await this.snapshotTasks(metrics);
    let auditEpoch: number;
    let events: PruneEvent[];
    do {
      auditEpoch = this.pruneEpoch;
      events = await this.readPruneEvents(metrics);
      // A read started before a concurrent append can return old manifest
      // bytes after removal starts. Retry rather than emit absence without
      // its already-synced audit event.
    } while (this.pruneEpoch !== auditEpoch);
    const unchanged = (id: string) => !this.pruningTasks.has(id) && (this.pruneEpochs.get(id) ?? 0) <= epoch;
    const result = {
      tasks: snapshot.tasks.filter(task => unchanged(task.task_id)),
      degraded: snapshot.degraded.filter(unchanged),
      ...(snapshot.migration_degraded ? { migration_degraded: snapshot.migration_degraded.filter(unchanged) } : {}),
      prune_events: events,
    };
    if (metrics) metrics.values.store_build_ms = performance.now() - started;
    return result;
  }

  /**
   * In-process async mutex serializing meta read-modify-write operations.
   * Two lanes: a GLOBAL queue for slug-reserving mutations
   * (createTask/pruneTask — slug reservations and the shared manifest) and PER-TASK
   * queues for task mutations (append / repairMeta / recoverRecord / pruneTask): two
   * different tasks' writes no longer queue behind each other. Reads are
   * never queued (unchanged) — atomic rename/link keeps them consistent.
   */
  private enqueue<T>(key: string | null, op: () => Promise<T>): Promise<T> {
    if (this.readOnly) return Promise.reject(new Error("Store is read-only"));
    const prior = key === null ? this.globalTail : this.taskTails.get(key) ?? Promise.resolve();
    const run = prior.then(op);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    if (key === null) {
      this.globalTail = tail;
    } else {
      this.taskTails.set(key, tail);
      // Reclaim settled tails with nothing newer chained behind them: the
      // deletion runs strictly after resolution, so an enqueue racing it
      // either chains onto the settled promise it already read (still
      // ordered) or starts a fresh chain — and the map stays bounded instead
      // of growing with every task the process ever mutated.
      void tail.then(() => {
        if (this.taskTails.get(key) === tail) this.taskTails.delete(key);
      });
    }
    return run;
  }

  /**
   * Shared directory walk behind listTasks and snapshotTasks: foldable task
   * entries plus the degraded list. A task lands in
   * degraded — with a one-line stderr warning naming the damage — when its
   * meta cannot be read/parsed (including a missing meta.json in an existing
   * directory: a create interrupted between mkdir and writeMeta) or its
   * records cannot be read/parsed and no valid recovery registration stands
   * in for them. Anything that folds is a normal entry, warnings or not.
   * The per-task folds go through the fold cache — a warm /state
   * build reads ZERO record files (one readdir per task directory is the
   * invalidation token); only tasks whose name set changed since the last
   * fold read anything, and then only the additions.
   */
  private async collectTasks(metrics?: RequestMetrics): Promise<TaskSnapshot> {
    let entries: Dirent[];
    try {
      entries = await this.io.taskEntries();
    } catch (e) {
      if (isErrnoException(e, "ENOENT")) {
        this.degradedWarnings.clear();
        return { tasks: [], degraded: [] };
      }
      throw e;
    }
    const snapshotRequest: SnapshotRequest = new Map();
    const out: TaskListEntry[] = [];
    const degraded: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const taskId = entry.name;
      if (!LEGACY_TASK_ID_PATTERN.test(taskId)) continue; // foreign dir names never resolve to a task path
      if (metrics) {
        if (taskId === PROJECT_TASK_ID) metrics.values.project_discovered++;
        else metrics.values.tasks_discovered++;
      }
      if (this.pruningTasks.has(taskId)) continue;
      const pruneEpoch = this.pruneEpochs.get(taskId);
      let meta: TaskMeta | null = null;
      let metaOk = true;
      try {
        meta = await this.io.readMeta(taskId, metrics);
      } catch (e) {
        if (this.pruningTasks.has(taskId) || !await this.io.entryExists(this.io.taskDir(taskId))) continue;
        metaOk = false;
        this.warnDegraded(taskId,
          `tut: warning: task ${taskId} degraded (meta unreadable/malformed): ${(e as Error).message}\n`,
        );
      }
      if (!metaOk || meta === null) {
        if (this.pruningTasks.has(taskId) || !await this.io.entryExists(this.io.taskDir(taskId))) continue;
        // null = missing meta.json in an existing dir — operation state gone, same class.
        if (metaOk) {
          this.warnDegraded(taskId, `tut: warning: task ${taskId} degraded ` +
            '(meta.json missing — create interrupted?): no parseable operation state\n');
        }
        degraded.push(taskId);
        continue;
      }
      if (metrics && taskId !== PROJECT_TASK_ID) {
        if (meta.workflow_snapshot !== undefined) metrics.values.inline_tasks++;
        if (meta.workflow_snapshot_ref !== undefined) metrics.values.ref_tasks++;
        metrics.workflowDigest(meta.workflow_snapshot?.digest);
        metrics.workflowDigest(meta.workflow_snapshot_ref?.digest);
      }
      let names: string[];
      try { names = await this.io.taskDirNames(taskId, metrics); }
      catch (error) {
        if (this.pruningTasks.has(taskId) || !await this.io.entryExists(this.io.taskDir(taskId))) continue;
        this.warnDegraded(taskId, `tut: warning: task ${taskId} degraded (directory unreadable): ${(error as Error).message}\n`);
        degraded.push(taskId);
        continue;
      }
      // A completed prune clears pruningTasks, but its epoch invalidates any
      // reader that already held the old meta. Missing names are not a new task.
      if (this.pruningTasks.has(taskId) || this.pruneEpochs.get(taskId) !== pruneEpoch) continue;
      if (taskId === PROJECT_TASK_ID) {
        let recordsOk = true;
        try {
          // project carries no derivation; this is a (cached) health probe only.
          await this.foldCache.probeRecords(taskId, names, metrics);
        } catch (e) {
          recordsOk = false;
          this.warnDegraded(taskId, `tut: warning: project scope degraded (records unreadable): ${(e as Error).message}\n`);
        }
        if (recordsOk) {
          out.push({
            task_id: taskId,
            title: meta.title,
            updated_at: meta.updated_at,
            version: meta.version,
            scope: "project"
          });
        } else {
          degraded.push(taskId);
        }
        continue;
      }
      let snapshot: import("../protocol/workflow.js").WorkflowSnapshot;
      let derived: Awaited<ReturnType<FoldCache["derivedFor"]>>;
      try {
        snapshot = await this.snapshots.resolve(meta, snapshotRequest, true, metrics);
        derived = await this.foldCache.derivedFor(
          taskId, meta.flow, meta.description, names, new Map(), snapshot, metrics,
        );
      } catch (e) {
        if (this.pruningTasks.has(taskId) || !await this.io.entryExists(this.io.taskDir(taskId))) continue;
        const migrationFailure = meta.workflow_snapshot === undefined && meta.workflow_snapshot_ref === undefined
          ? this.migrationFailures.get(taskId) : undefined;
        this.warnDegraded(taskId,
          `tut: warning: task ${taskId} degraded (records unreadable/unparseable): ` +
          (migrationFailure ? `automatic legacy migration failed: ${migrationFailure}` : (e as Error).message) + '\n',
        );
        degraded.push(taskId);
        continue;
      }
      if (!derived || this.pruningTasks.has(taskId) ||
        this.pruneEpochs.get(taskId) !== pruneEpoch) continue;
      out.push({
        task_id: taskId,
        title: meta.title,
        updated_at: meta.updated_at,
        workflow_edges: structuredClone(snapshot.catalog.actions
          .filter(action => action.flow === snapshot.flow && action.position === derived.status)
          .map(action => ({ ...action, to_properties: snapshot.states[snapshot.flow]![action.to]! }))),
        workflow_digest: snapshot.digest,
        state_properties: structuredClone(snapshot.states[snapshot.flow]![derived.status]!),
        status: derived.status,
        waiting_for: derived.waiting_for,
        needs_attention: derived.needs_attention,
        pending_since: derived.pending_since ?? null,
        round_count: derived.round_count ?? 0,
        current_round_started_at: derived.current_round_started_at ?? meta.created_at,
        warnings: structuredClone(derived.warnings),
        // Disk-max version, not meta.version alone: an
        // out-of-band landed record (the corruption threat model itself)
        // must lift the reported version so version-diff consumers see it
        // without any quiet-round reads — the 0.6.0 tail re-read's
        // self-healing visibility at zero steady-state cost.
        version: Math.max(meta.version, maxRecordVersionOf(names)),
        flow: meta.flow ?? UNRECORDED_FLOW, // deferred registration item: always present, normalized
        ...(meta.cast !== undefined ? { cast: meta.cast } : {}),
        ...(meta.checkout !== undefined ? { checkout: meta.checkout } : {}),
      });
    }
    out.sort((a, b) => a.task_id.localeCompare(b.task_id));
    degraded.sort();
    const stillDegraded = new Set(degraded);
    for (const id of this.degradedWarnings.keys()) {
      if (!stillDegraded.has(id)) this.degradedWarnings.delete(id);
    }
    for (const id of this.migrationFailures.keys()) {
      if (!stillDegraded.has(id)) this.migrationFailures.delete(id);
    }
    const migrationDegraded = degraded.filter(id => this.migrationFailures.has(id));
    return { tasks: out, degraded, ...(migrationDegraded.length ? { migration_degraded: migrationDegraded } : {}) };
  }

  private warnDegraded(taskId: string, message: string): void {
    if (this.degradedWarnings.get(taskId) === message) return;
    this.degradedWarnings.set(taskId, message);
    process.stderr.write(message);
  }

  private async uniqueSlug(base: string): Promise<string> {
    await this.io.ensureTasksDir();
    const reserved = await prunedTaskIds(this.io);
    let candidate = base;
    if (candidate === PROJECT_TASK_ID) candidate = `${base}-${shortSuffix()}`;
    while (reserved.has(candidate) || await this.io.entryExists(path.join(this.io.tasksDir(), candidate))) {
      candidate = `${base}-${shortSuffix()}`;
    }
    return candidate;
  }
}
