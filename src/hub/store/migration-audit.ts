/** Store-owned write-ahead state for startup migration audit delivery. */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AppendInput } from './artifacts.js';
import { isErrnoException, LEGACY_TASK_ID_PATTERN } from './artifacts.js';
import type { RecordIO } from './record-io.js';

export interface FreezeResult {
  frozen: string[];
  skipped: string[];
  failed: { task_id: string; reason: string }[];
  /** Startup-only evidence that an unfrozen task or interrupted intent exists. */
  upgrading?: boolean;
}
interface Batch {
  id: string;
  plans: Record<string, string>;
  result?: FreezeResult;
  audited?: boolean;
}
interface Ledger {
  schema_version: 1;
  batches: Batch[];
  recovery?: { preserved: string[]; reason: string; source: 'primary' | 'backup' | 'rescan' };
}

/** Opening a listener with unattempted legacy tasks would misreport storage damage. */
export class MigrationAuditError extends Error {}

function parseLedger(text: string, file: string): Ledger {
  const ledger = JSON.parse(text) as Ledger;
  if (ledger?.schema_version !== 1 || !Array.isArray(ledger.batches) ||
    (ledger.recovery !== undefined && (!ledger.recovery ||
      !['primary', 'backup', 'rescan'].includes(ledger.recovery.source) || typeof ledger.recovery.reason !== 'string' ||
      !Array.isArray(ledger.recovery.preserved) || ledger.recovery.preserved.some(item => typeof item !== 'string'))) ||
    ledger.batches.some(batch =>
    !batch || typeof batch.id !== 'string' || !batch.id ||
    (batch.audited !== undefined && typeof batch.audited !== 'boolean') ||
    (batch.audited === true && !batch.result) ||
    !batch.plans || typeof batch.plans !== 'object' ||
    Array.isArray(batch.plans) || Object.entries(batch.plans).some(([id, digest]) =>
      !LEGACY_TASK_ID_PATTERN.test(id) || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) ||
    (batch.result !== undefined && (!batch.result || !Array.isArray(batch.result.frozen) || !Array.isArray(batch.result.skipped) ||
      !Array.isArray(batch.result.failed) ||
      [...batch.result.frozen, ...batch.result.skipped].some(id => typeof id !== 'string' || !LEGACY_TASK_ID_PATTERN.test(id)) ||
      batch.result.failed.some(item => !item || typeof item.task_id !== 'string' || !LEGACY_TASK_ID_PATTERN.test(item.task_id) ||
        typeof item.reason !== 'string' || !item.reason))))) throw new Error(`invalid migration audit state: ${file}`);
  return ledger;
}

/** Plans, completed results and audit acknowledgements only accumulate. */
function mergeLedgers(copies: Ledger[]): Ledger {
  const merged: Ledger = { schema_version: 1, batches: [] };
  const batches = new Map<string, Batch>();
  for (const ledger of copies) {
    for (const incoming of ledger.batches) {
      const current = batches.get(incoming.id);
      if (!current) {
        const copy = structuredClone(incoming);
        batches.set(copy.id, copy); merged.batches.push(copy); continue;
      }
      for (const [id, digest] of Object.entries(incoming.plans)) {
        if (Object.hasOwn(current.plans, id) && current.plans[id] !== digest)
          throw new MigrationAuditError(`conflicting migration intent ${incoming.id}/${id}; audit copies retained`);
        current.plans[id] = digest;
      }
      if (current.result && incoming.result) {
        const { upgrading: _left, ...left } = current.result;
        const { upgrading: _right, ...right } = incoming.result;
        if (!isDeepStrictEqual(left, right))
          throw new MigrationAuditError(`conflicting completed migration results ${incoming.id}; audit copies retained`);
      }
      if (!current.result && incoming.result) current.result = structuredClone(incoming.result);
      if (incoming.audited) current.audited = true;
    }
    if (ledger.recovery) {
      merged.recovery = { ...ledger.recovery,
        preserved: [...new Set([...(merged.recovery?.preserved ?? []), ...ledger.recovery.preserved])] };
    }
  }
  return merged;
}

/** Caller owns the Store global mutation queue; task writes retain their queues. */
export async function migrateWithAudit(
  root: string, io: RecordIO,
  freeze: (prepare: (id: string, digest: string) => Promise<void>) => Promise<FreezeResult>,
  inspect: (id: string) => Promise<{ digest: string } | undefined>,
  publish: (input: AppendInput) => Promise<unknown>,
  report: (result: FreezeResult) => void,
): Promise<FreezeResult> {
  const file = path.join(root, 'migration-audit.json');
  const backup = path.join(root, 'migration-audit.backup.json');
  const paths = [file, backup];
  const reads = await Promise.allSettled(paths.map(async source => parseLedger(await io.readText(source), source)));
  const valid: Ledger[] = [];
  const damaged: { source: string; error: unknown }[] = [];
  for (let i = 0; i < reads.length; i++) {
    const entry = reads[i]!;
    if (entry.status === 'fulfilled') valid.push(entry.value);
    else if (!isErrnoException(entry.reason, 'ENOENT')) damaged.push({ source: paths[i]!, error: entry.reason });
  }
  // A valid primary can still precede a completed backup write. Never infer a
  // known result again from live tasks: tasks may have been archived meanwhile.
  const ledger = mergeLedgers(valid);
  if (damaged.length) {
    const preserved: string[] = [];
    const reason = damaged.map(item => `${item.source}: ${(item.error as Error).message}`).join('; ');
    try {
      for (const item of damaged) {
        const target = `${item.source}.${randomUUID()}.corrupt`;
        await io.preserveFile(item.source, target);
        preserved.push(target);
      }
      ledger.recovery = { preserved: [...(ledger.recovery?.preserved ?? []), ...preserved], reason,
        source: reads[0]?.status === 'fulfilled' ? 'primary' : valid.length ? 'backup' : 'rescan' };
      await io.writeJson(backup, ledger);
      await io.writeJson(file, ledger);
      process.stderr.write(`tut: warning: migration audit state recovered from ${ledger.recovery.source}; ` +
        `preserved=${preserved.join(',')}; ${reason}\n`);
    } catch (failure) {
      throw new MigrationAuditError(`cannot recover migration audit state ${file}: ${(failure as Error).message}; ` +
        `preserved=${preserved.join(',')}; restore storage access and restart before serving legacy tasks`);
    }
  }
  const save = async () => {
    // A readable copy of every intent precedes both publication and task metadata.
    await io.writeJson(backup, ledger);
    await io.writeJson(file, ledger);
  };
  const retain = (batch: Batch) => { if (!ledger.batches.includes(batch)) ledger.batches.push(batch); };
  const flush = async (batch: Batch) => {
    if (!batch.result || batch.audited) return;
    try {
      // A landed append can be followed by a crash before acknowledging it here.
      const records = await io.readRecords('project');
      if (!records.some(record => (record.payload.migration as { id?: string } | undefined)?.id === batch.id)) {
        const { frozen, failed } = batch.result;
        const summary = `已自动迁移 ${frozen.length} 个任务`;
        await publish({
          role: 'system', agent: 'tut', content_type: 'note', payload: {
            summary,
            body: `${summary}。使用固定 legacy 基线及重放一致性校验，只添加 meta 快照引用，保留原始记录、版本和时间。\n\n` +
              (failed.length ? `以下 ${failed.length} 个任务迁移失败，原始数据保留于 degraded 名单：\n\n` +
                failed.map(item => `- ${item.task_id}: ${item.reason}`).join('\n') : '迁移失败：0。') +
              (ledger.recovery ? `\n\n迁移审计状态已通过 ${ledger.recovery.source} 恢复：${ledger.recovery.reason}；原件保存在 ${ledger.recovery.preserved.join(', ')}。` : ''),
            migration: { kind: 'legacy-workflow-snapshot', id: batch.id, frozen, failed,
              ...(ledger.recovery ? { audit_recovery: ledger.recovery } : {}) },
          },
        });
      }
      batch.audited = true;
      await save();
    } catch (error) {
      batch.audited = false;
      process.stderr.write(`tut: warning: startup migration audit ${batch.id} pending in ${file}: ${(error as Error).message}; ` +
        'repair project storage through tut repair-meta / tut recover-record, then restart; healthy tasks remain available\n');
    }
  };
  for (const batch of ledger.batches) await flush(batch);
  const batch = ledger.batches.find(item => !item.result) ?? { id: randomUUID(), plans: {} };
  const result = await freeze(async (id, digest) => {
    batch.plans[id] = digest;
    retain(batch);
    // Durable intent precedes the task's atomic metadata update.
    try { await save(); }
    catch (error) { throw new MigrationAuditError(`cannot persist migration intent in ${file}: ${(error as Error).message}`); }
  });
  for (const id of result.skipped) {
    if (batch.plans[id] && (await inspect(id))?.digest === batch.plans[id]) result.frozen.push(id);
  }
  result.frozen.sort();
  result.skipped = result.skipped.filter(id => !result.frozen.includes(id));
  if (Object.keys(batch.plans).length) result.upgrading = true;
  report(result);
  if (!result.upgrading) return result;
  // Persistent damage alone is already covered by its original startup summary.
  if (!result.frozen.length && ledger.batches.some(item => item.result && isDeepStrictEqual(item.result.failed, result.failed))) return result;
  if (result.frozen.length || result.failed.length) {
    retain(batch);
    batch.result = result;
    await save();
    await flush(batch);
  }
  return result;
}
