import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Store, type AppendInput } from '../../../src/hub/store.js';
import { RecordIO } from '../../../src/hub/store/record-io.js';
import type { PublishIntentInput } from '../../../src/protocol/publish-intent.js';
const fields = { summary: 'Actual result', body: 'Actual verification; no code changes.', code_changed: false, no_code_reason: 'no code changes.' };
const payload = { summary: 'Actual result', body: 'Actual evidence' };
let tmp: string, root: string, store: Store, taskId: string, catalogVersion: string;
beforeEach(async () => { tmp = mkdtempSync(path.join(os.tmpdir(), 'tut-store-intent-')); root = path.join(tmp, '.context-hub'); store = new Store(root); taskId = (await store.createTask({ title: 'Intent', description: 'd', creator: 'test', role: 'human', flow: 'direct' })).task_id; await store.whenSwept; catalogVersion = (await store.readTask(taskId)).publication_guidance!.catalog_version; });
afterEach(() => { vi.restoreAllMocks(); rmSync(tmp, { recursive: true, force: true }); });
const request = (extra: Partial<PublishIntentInput> = {}): PublishIntentInput => ({ task_id: taskId, role: 'executor', intent: 'deliver', fields, expected_version: 0, catalog_version: catalogVersion, ...extra });
const bytes = () => Object.fromEntries(readdirSync(path.join(root, 'tasks', taskId)).sort().map(n => [n, readFileSync(path.join(root, 'tasks', taskId, n), 'utf8')]));
const barrier = () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; };

describe('atomic Store intent write path', () => {
  it('appends once without reentering the queue and warms the same read projection', async () => {
    const result = await store.publishIntent(request());
    expect(result).toMatchObject({ version: 1, status: 'reviewing', needs_attention: false, resolved: { content_type: 'code_changes' } });
    const read = await store.readTask(taskId);
    expect(read.versions).toHaveLength(1);
    expect(read.versions[0]!.payload).toEqual({ summary: fields.summary, body: fields.body });
    expect(read.publication_guidance!.basis_version).toBe(1);
    expect((await new Store(root).readTask(taskId)).publication_guidance).toEqual(read.publication_guidance);
  });

  it.each([
    { intent: 'unknown' }, { expected_version: 10 }, { catalog_version: 'old' }, { fields: { ...fields, ref_version: 1 } },
    { fields: { summary: 'Actual' } }, { fields: { ...fields, code_changed: true } }, { intent: 'respond' },
    { targets: ['stale'] }, { targets: [] }, { primary_target: 'stale' },
  ])('fails with zero record/meta bytes changed for %j', async change => {
    const before = bytes();
    await expect(store.publishIntent(request(change))).rejects.toHaveProperty('details.candidates');
    expect(bytes()).toEqual(before);
    expect((await store.listTasks())[0]!.version).toBe(0);
  });

  it.each(['待填写', 'TODO', ' TBD '])('rejects placeholder commits %j with zero writes while valid and explicit inputs remain usable', async placeholder => {
    const commits = ['abc123', placeholder];
    const before = bytes();
    await expect(store.publishIntent(request({ fields: { ...payload, code_changed: true, commits } }))).rejects.toMatchObject({
      code: 'MISSING_INPUTS', details: { field: 'fields.commits', missing_inputs: ['fields.commits'], observed_version: 0, catalog_version: catalogVersion, candidates: expect.any(Array) },
    });
    expect(bytes()).toEqual(before);
    expect((await store.readTask(taskId)).versions).toEqual([]);
    expect((await store.listTasks())[0]!.version).toBe(0);
    expect(await store.publishIntent(request({ fields: { ...payload, code_changed: true, commits: ['abc123'] } }))).toMatchObject({ version: 1 });
    expect(await store.append(taskId, { role: 'executor', content_type: 'code_changes', payload: { ...payload, commits } })).toMatchObject({ version: 2 });
    expect((await store.readTask(taskId)).versions[1]!.payload.commits).toEqual(commits);
  });

  it.each([{ toString: 0 }, { toString: null, valueOf: null }].map(role => ({ role })))('returns structured role errors for %j without changing a nonempty task', async ({ role }) => {
    await store.append(taskId, { role: 'architect', content_type: 'note', payload });
    const before = bytes();
    await expect(store.publishIntent(request({ role: role as unknown as string, expected_version: 1 }))).rejects.toMatchObject({
      code: 'INPUT_CONFLICT', details: { field: 'role', observed_version: 1, catalog_version: catalogVersion, candidates: [] },
    });
    expect(bytes()).toEqual(before);
    expect((await store.readTask(taskId)).versions).toHaveLength(1);
    expect((await store.listTasks())[0]!.version).toBe(1);
  });

  it('rejects two identical-version competitors except the first successful one', async () => {
    const entered = barrier(), release = barrier();
    const original = RecordIO.prototype.writeRecordExclusive;
    vi.spyOn(RecordIO.prototype, 'writeRecordExclusive').mockImplementationOnce(async function(this: RecordIO, ...args) { entered.resolve(); await release.promise; return original.apply(this, args); });
    const first = store.publishIntent(request());
    await entered.promise;
    const second = store.publishIntent(request());
    release.resolve();
    const results = await Promise.allSettled([first, second]);
    expect(results[0]).toMatchObject({ status: 'fulfilled', value: { version: 1 } });
    expect(results[1]).toMatchObject({ status: 'rejected', reason: { code: 'VERSION_CONFLICT', details: { observed_version: 1 } } });
    expect((await store.readTask(taskId)).versions).toHaveLength(1);
  });

  it.each(['note', 'code_changes', 'decision'])('rechecks read-before-concurrent %s behind a controlled write barrier', async type => {
    const entered = barrier(), release = barrier();
    const original = RecordIO.prototype.writeRecordExclusive;
    vi.spyOn(RecordIO.prototype, 'writeRecordExclusive').mockImplementationOnce(async function(this: RecordIO, ...args) { entered.resolve(); await release.promise; return original.apply(this, args); });
    await store.readTask(taskId);
    const competing = store.append(taskId, { role: type === 'decision' ? 'human' : 'executor', content_type: type, payload: { ...payload, ...(type === 'decision' ? { decision: 'close' } : {}) } });
    await entered.promise;
    const intent = store.publishIntent(request());
    const outcome = intent.catch(e => e as unknown);
    release.resolve(); await competing;
    expect(await outcome).toMatchObject({ code: 'VERSION_CONFLICT', details: { observed_version: 1 } });
    expect((await store.readTask(taskId)).versions).toHaveLength(1);
  });

  it('compares actual records when metadata lags and never rewrites meta on failure', async () => {
    const metaFile = path.join(root, 'tasks', taskId, 'meta.json');
    const old = readFileSync(metaFile, 'utf8');
    await store.append(taskId, { role: 'architect', content_type: 'note', payload });
    // Temporary crash-window fixture: landed record with metadata from before it.
    writeFileSync(metaFile, old);
    const before = bytes();
    await expect(store.publishIntent(request())).rejects.toMatchObject({ code: 'VERSION_CONFLICT', details: { observed_version: 1 } });
    expect(bytes()).toEqual(before);
    expect(await store.publishIntent(request({ expected_version: 1 }))).toMatchObject({ version: 2 });
    expect((await store.readTask(taskId)).versions.map(v => v.version)).toEqual([1, 2]);
  });

  it('returns the landed version when post-write bookkeeping fails, then rejects a stale retry', async () => {
    vi.spyOn(RecordIO.prototype, 'writeMeta').mockRejectedValueOnce(new Error('injected metadata failure'));
    const result = await store.publishIntent(request());
    expect(result).toMatchObject({ version: 1, needs_attention: true, resolved: { content_type: 'code_changes' } });
    const before = bytes();
    await expect(store.publishIntent(request())).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(bytes()).toEqual(before);
    expect((await store.readTask(taskId)).versions).toHaveLength(1);
  });

  it('checks existing lint before writing assessments and accepts an exact supported repair', async () => {
    taskId = (await store.createTask({ title: 'Lint evidence', description: '## 验收场景\n1. The actual result works', creator: 'test', role: 'human', flow: 'direct' })).task_id;
    await store.publishIntent(request());
    const assess = request({ role: 'reviewer', intent: 'evaluate', outcome: 'pass', expected_version: 1, fields: payload });
    const before = bytes();
    await expect(store.publishIntent(assess)).rejects.toMatchObject({ code: 'MISSING_INPUTS', details: { missing_inputs: expect.arrayContaining(['payload.body']) } });
    expect(bytes()).toEqual(before);
    const explicit = await store.append(taskId, { role: 'reviewer', content_type: 'review', payload: { ...payload, verdict: 'pass', ref_version: 1 } });
    expect(explicit.needs_attention).toBe(true);
    const read = await store.readTask(taskId);
    const action = read.publication_guidance!.by_role.reviewer!.actions.find(a => a.phase === 'repair')!;
    const scope = read.publication_guidance!.by_role.reviewer!.actions.find(a => a.repair?.code === 'REVIEW_SCOPE_SECTION_MISSING')!;
    const beforeRepair = bytes();
    await expect(store.publishIntent(request({ role: 'reviewer', intent: scope.intent, targets: [scope.id], expected_version: 2,
      fields: { ...payload, exit_conditions: [{ id: 1, verdict: '满足', evidence: 'Actual check' }] } }))).rejects.toMatchObject({ code: 'MISSING_INPUTS' });
    expect(bytes()).toEqual(beforeRepair);
    const repair = request({ role: 'reviewer', intent: action.intent, targets: [action.id], expected_version: 2, fields: { summary: 'Verified', body: '## 超出规格的改动\n无，已核对实际实现。', exit_conditions: [{ id: 1, verdict: '满足', evidence: 'Executed the actual acceptance check' }] } });
    const fixed = await store.publishIntent(repair);
    expect(fixed).toMatchObject({ version: 3, needs_attention: false, resolved: { ref_version: 2 } });
  });

  it('does not create project metadata or task intent records', async () => {
    await expect(store.publishIntent(request({ task_id: 'project' }))).rejects.toMatchObject({ code: 'NOT_APPLICABLE' });
    expect(readdirSync(path.join(root, 'tasks'))).toEqual([taskId]);
  });

  it.each([
    { role: 'mystery', content_type: 'strange', payload },
    { role: 'reviewer', content_type: 'review', payload: { ...payload, verdict: 'nonsense' } },
    { role: 'reviewer', content_type: 'review', payload: { ...payload, verdict: 'fail_design' } },
  ])('preserves the original explicit acceptance of %j', async input => {
    const result = await store.append(taskId, input as AppendInput);
    expect(result).toMatchObject({ version: 1, needs_attention: true });
    expect((await store.readTask(taskId)).versions[0]).toMatchObject(input);
  });
});
