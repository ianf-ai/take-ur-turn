import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../../../src/hub/store.js';
import { derive, initialCursor, foldOntoCursor, latestStatusFlipVersion } from '../../../src/hub/state-machine.js';
import { foldWithLint } from '../../../src/hub/record-lint.js';
import { loadWorkflowSnapshot, snapshotCatalog } from '../../../src/hub/workflow-snapshot.js';
import { initialRelations, projectRecordRelations } from '../../../src/hub/record-relations.js';
import { custom, record, scenario } from './workflow-fixtures.js';
import type { WorkflowDeclaration } from '../../../src/protocol/workflow.js';

vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open), link: vi.fn(actual.link) };
});
const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

let tmp: string, root: string, store: Store;
beforeEach(async () => { tmp = await mkdtemp(path.join(os.tmpdir(), 'tut-workflow-')); root = path.join(tmp, '.context-hub'); store = new Store(root); });
afterEach(async () => { vi.restoreAllMocks(); await rm(tmp, { recursive: true, force: true }); });
async function source(d = custom()) {
  await mkdir(path.join(tmp, 'jobs'), { recursive: true });
  for (const r of d.roles) { r.skill = `jobs/${r.id}.md`; await writeFile(path.join(tmp, r.skill), `${r.id} frozen bytes\r\n`); }
  await writeFile(path.join(tmp, 'workflow.json'), JSON.stringify(d));
  return d;
}
const input = (title: string) => ({ title, description: 'actual scope', creator: 'human', role: 'human', workflow: { path: 'workflow.json' }, flow: 'custom' });
async function append(id: string, role: string, type: string, payload = {}) {
  return store.append(id, { role, content_type: type, payload: { summary: type, body: 'actual evidence', ...payload } });
}
describe('task-frozen workflow', () => {
  it('isolates file changes, all read surfaces and cold/hot cursors', async () => {
    const declaration = await source();
    const a = await store.createTask(input('a'));
    const snapshot = (await store.readTask(a.task_id)).workflow_snapshot!;
    const changed = structuredClone(declaration); changed.roles[0]!.default_route = 'new-agent';
    const implementation = changed.flows[0]!.nodes.implementing!;
    if (implementation.kind !== 'work') throw new Error('fixture implementation must be work');
    implementation.deliver = ['code_changes'];
    await writeFile(path.join(tmp, 'workflow.json'), JSON.stringify(changed));
    await writeFile(path.join(tmp, 'jobs/architect.md'), 'changed job');
    const b = await store.createTask(input('b'));
    expect(b.workflow_digest).not.toBe(a.workflow_digest);
    const snapshotB = (await store.readTask(b.task_id)).workflow_snapshot!;
    expect(snapshotB.roles[0]!.default_route).toBe('new-agent');
    expect(snapshotB.roles[0]!.skill_body).toBe('changed job');
    const history = [record(1, 'architect', 'design'), record(2, 'executor', 'revision')];
    expect(derive(a.task_id, history, 'custom', snapshot)!.status).toBe('first');
    expect(derive(b.task_id, history, 'custom', snapshotB)!.status).toBe('implementing');
    expect((await new Store(root).readTask(a.task_id)).workflow_snapshot).toEqual(snapshot);
    expect(snapshot.roles[0]!.skill_body).toBe('architect frozen bytes\r\n');
    await append(a.task_id, 'architect', 'design');
    const pub = await append(a.task_id, 'executor', 'code_changes');
    const full = await store.readTask(a.task_id);
    const incremental = await store.readTask(a.task_id, 2);
    expect(incremental.workflow_snapshot).toEqual(snapshot);
    expect(incremental.status).toBe(full.status);
    expect(incremental.versions).toHaveLength(1);
    const list = (await store.listTasks()).find(t => t.task_id === a.task_id)!;
    expect([a.workflow_digest, pub.workflow_digest, list.workflow_digest, full.workflow_digest]).toEqual(Array(4).fill(snapshot.digest));
    expect(pub.state_properties).toEqual(list.state_properties);
    const cold = derive(a.task_id, full.versions, snapshot.flow, snapshot)!;
    for (let i = 0; i <= full.versions.length; i++) {
      const hot = foldOntoCursor(foldOntoCursor(initialCursor(snapshot.flow, snapshot), full.versions.slice(0, i), snapshot.flow, snapshot), full.versions.slice(i), snapshot.flow, snapshot);
      expect(hot.status).toBe(cold.status); expect(hot.warnings).toEqual(cold.warnings);
    }
    expect(latestStatusFlipVersion(full.versions, snapshot.flow, snapshot)).toBe(2);
  });
  it('fails before allocating a task, with source diagnostics', async () => {
    await source();
    for (const broken of [ { ...input('missing flow'), flow: undefined }, { ...input('bad file'), workflow: { path: 'absent.json' } } ]) {
      await expect(store.createTask(broken as never)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    }
    await writeFile(path.join(tmp, 'jobs/audit_b.md'), '');
    await rm(path.join(tmp, 'jobs/audit_b.md'));
    const failure=await store.createTask(input('bad job')).catch(error=>error as Error);
    expect(failure).toBeInstanceOf(Error);
    const diagnostic=JSON.parse((failure as Error).message);
    expect(diagnostic.path).toBe(path.join(tmp,'workflow.json'));
    expect(JSON.parse(diagnostic.reason).path).toBe(path.join(tmp,'jobs','audit_b.md'));
    expect(await readdir(path.join(root, 'tasks')).catch(() => [])).toEqual([]);
  });
  for (const variant of ['independent', 'previous', 'same-role'] as const) it(`resolves actual position subjects (${variant}) and rework chains`, async () => {
    await source(custom(variant));
    const a = await store.createTask(input(variant));
    await append(a.task_id, 'architect', 'design');
    await append(a.task_id, 'executor', 'code_changes');
    await append(a.task_id, 'reviewer', 'review', { verdict: 'pass', ref_version: 2 });
    const task = await store.readTask(a.task_id);
    const role = variant === 'same-role' ? 'reviewer' : 'audit_b';
    const actions = task.publication_guidance!.by_role[role]!.actions.filter(a => a.intent === 'evaluate');
    expect(actions).toHaveLength(4);
    expect(actions.every(a => a.fields.ref_version === (variant === 'previous' ? 3 : 2) && a.availability !== 'blocked')).toBe(true);
    await append(a.task_id, role, 'review', { verdict: 'fail_code', ref_version: variant === 'previous' ? 3 : 2 });
    await append(a.task_id, 'executor', 'revision', { ref_version: 4 });
    const next = await store.readTask(a.task_id);
    expect(next.publication_guidance!.by_role.reviewer!.actions.filter(a => a.intent === 'evaluate').every(a => a.fields.ref_version === 5)).toBe(true);
    const snap = next.workflow_snapshot!, compiled = snapshotCatalog(snap);
    const relations = projectRecordRelations(compiled, initialRelations(compiled, snap.flow), next.versions);
    expect(relations.reviews).toEqual([expect.objectContaining({ version: 3, subject: 2 }), expect.objectContaining({ version: 4, subject: variant === 'previous' ? 3 : 2 })]);
  });
  it('completes unique subjects while preserving wrong-author and duplicate gaps', async () => {
    await source();
    const snap = await loadWorkflowSnapshot(root, { path: 'workflow.json' }, 'custom');
    const compiled = snapshotCatalog(snap);
    const prefix = [record(1, 'architect', 'design'), record(2, 'executor', 'code_changes')];
    const invalid = projectRecordRelations(compiled, initialRelations(compiled, 'custom'), [...prefix, record(3, 'unknown', 'review', { verdict: 'pass', ref_version: 2 })]);
    expect(invalid.chain).toBeUndefined(); expect(invalid.reviews ?? []).toHaveLength(0);
    const completed = projectRecordRelations(compiled, initialRelations(compiled, 'custom'), [...prefix, record(3, 'reviewer', 'review', { verdict: 'pass', ref_version: 1 })]);
    expect(completed.chain).toEqual({ delivery: 2, predecessor: 3, position: 'second' });
    expect(completed.reviews).toEqual([expect.objectContaining({ version: 3, subject: 2, delivery: 2 })]);
    expect(completed.diagnostics).toEqual([expect.objectContaining({ code: 'REFERENCE_COMPLETED', source_version: 3 })]);
    expect(completed.sources[3]!.record.payload.ref_version).toBe(1);
    const duplicate = projectRecordRelations(compiled, initialRelations(compiled, 'custom'), [...prefix, record(2, 'executor', 'code_changes')]);
    expect(duplicate.chain).toBeUndefined();
  });
  it('keeps fail_design/design/implementation return guidance coherent', async () => {
    await source();
    const a = await store.createTask(input('design loop'));
    await append(a.task_id, 'architect', 'design'); await append(a.task_id, 'executor', 'code_changes');
    await append(a.task_id, 'reviewer', 'review', { verdict: 'fail_design', ref_version: 2 });
    await append(a.task_id, 'architect', 'design', { ref_version: 3 });
    const task = await store.readTask(a.task_id);
    expect(task.publication_guidance!.by_role.executor!.actions.some(a => a.intent === 'respond' && a.fields.ref_version === 3 && a.availability !== 'blocked')).toBe(true);
    await append(a.task_id, 'executor', 'revision', { ref_version: 3 });
    expect((await store.readTask(a.task_id)).publication_guidance!.unresolved_returns).toEqual([]);
  });
  it('new default approve absorbs, while fixed legacy freeze preserves approved and later review', async () => {
    const a = await store.createTask({ title: 'new', creator: 'human', role: 'human', description: 'scope', flow: 'solo' });
    await append(a.task_id, 'executor', 'code_changes');
    expect((await append(a.task_id, 'human', 'decision', { decision: 'approve' })).status).toBe('closed');
    // Fixture setup simulates pre-switch disk, not a product write path.
    const dir = path.join(root, 'tasks', 'legacy'); await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'meta.json'), JSON.stringify({ task_id: 'legacy', title: 'old', flow: 'solo', version: 3, created_at: '2026-01-01', updated_at: '2026-01-01' }));
    const records = [record(1, 'executor', 'revision'), record(2, 'human', 'decision', { decision: 'approve' }), record(3, 'reviewer', 'review', { verdict: 'pass', ref_version: 1 })].map(r => ({ ...r, task_id: 'legacy', timestamp: '2026-01-01' }));
    for (const r of records) await writeFile(path.join(dir, `v00${r.version}.${r.content_type}.json`), JSON.stringify(r));
    await expect(store.readTask('legacy')).rejects.toThrow('freeze-existing');
    const result = await store.freezeExisting(); expect(result.failed).toEqual([]); expect(result.frozen).toEqual(['legacy']);
    const task = await store.readTask('legacy'); expect(task.status).toBe('pending_approval');
    const old = foldWithLint(initialCursor('solo'), records, 'solo');
    const snapshot = task.workflow_snapshot!;
    expect(foldWithLint(initialCursor('solo', snapshot), records, 'solo', '', snapshot)).toEqual(old);
    const bytes = await readFile(path.join(dir, 'meta.json'), 'utf8');
    expect((await store.freezeExisting()).skipped.sort()).toEqual(['legacy', 'new']);
    expect(await readFile(path.join(dir, 'meta.json'), 'utf8')).toBe(bytes);
    await expect(store.repairMeta('legacy', {})).rejects.toThrow('nothing to repair');
  });
});

it('keeps revision diagnostics and repairs identical on the frozen full loop', async () => {
  const a = await store.createTask({ title: 'lint loop', creator: 'human', role: 'human', description: '## 验收场景\n1. The actual result works', flow: 'full' });
  await append(a.task_id, 'architect', 'design'); await append(a.task_id, 'executor', 'code_changes');
  await append(a.task_id, 'reviewer', 'review', { verdict: 'fail_design', ref_version: 2, exit_conditions: [{ id: 1, verdict: '不满足', evidence: 'actual issue' }], body: '## 超出规格的改动\n无' });
  await append(a.task_id, 'architect', 'design', { ref_version: 3 });
  expect((await append(a.task_id, 'executor', 'code_changes')).warnings!.some(w => w.code === 'EXPECTED_REVISION')).toBe(true);
  await append(a.task_id, 'executor', 'note');
  const revision = await append(a.task_id, 'executor', 'revision', { ref_version: 3 });
  expect(revision.warnings ?? []).toEqual([]);
  const task = await store.readTask(a.task_id), snapshot = task.workflow_snapshot!;
  const expected = foldWithLint(initialCursor('full'), task.versions, 'full', '## 验收场景\n1. The actual result works');
  const actual = foldWithLint(initialCursor('full', snapshot), task.versions, 'full', '## 验收场景\n1. The actual result works', snapshot);
  expect(actual.warnings).toEqual(expected.warnings);
  expect(actual.status).toBe(expected.status);
});

it('preserves a healthy snapshot and immutable routes when unrelated metadata is repaired', async () => {
  await source();
  const a = await store.createTask({ ...input('repair frozen'), cast: { audit_b: 'actual-agent' }, checkout: { kind: 'current' } });
  const file = path.join(root, 'tasks', a.task_id, 'meta.json');
  await store.relocateSnapshots({ to: 'inline', task_id: a.task_id });
  const meta = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...meta, version: -1 }));
  await expect(store.repairMeta(a.task_id, { flow: 'full' })).rejects.toThrow('cannot change');
  await store.repairMeta(a.task_id, { flow: 'custom', cast: { audit_b: 'actual-agent' } });
  const task = await store.readTask(a.task_id);
  expect(task.workflow_snapshot).toEqual(meta.workflow_snapshot);
  expect(task.cast).toEqual(meta.cast); expect(task.checkout).toEqual(meta.checkout);
  const corrupted = { ...meta.workflow_snapshot, digest: 'bad digest' };
  await writeFile(file, JSON.stringify({ ...meta, workflow_snapshot: corrupted }));
  expect((await store.freezeExisting()).failed[0]!.task_id).toBe(a.task_id);
  await expect(store.repairMeta(a.task_id, {})).rejects.toThrow('workflow_snapshot invalid');
  expect(JSON.parse(await readFile(file, 'utf8')).workflow_snapshot).toEqual(corrupted);
});

it('uses frozen roles for route defaults, whitelist validation and launch prechecks', async () => {
  const { resolveAgentRouteWithSource } = await import('../../../src/core/common/workspace.js');
  const { parseConfigValue } = await import('../../../src/core/common/config.js');
  const { assertLaunchStateGate } = await import('../../../src/protocol/launch-policy.js');
  await source();
  const snapshot = await loadWorkflowSnapshot(root, { path: 'workflow.json' }, 'custom');
  const opts = { projectRoot: tmp, userConfigDir: tmp, workflowSnapshot: snapshot };
  expect((await resolveAgentRouteWithSource('audit_b', undefined, opts)).route).toEqual({ agent: 'codex', args: ['-m', 'audit'] });
  await expect(resolveAgentRouteWithSource('unknown', { unknown: 'explicit-but-undeclared' }, opts)).rejects.toThrow('unknown task workflow role');
  expect(parseConfigValue('auto.launch_roles', 'audit_b', snapshot).ok).toBe(true);
  expect(parseConfigValue('auto.launch_roles', 'unknown', snapshot).ok).toBe(false);
  const request = { kind: 'round' as const, task_id: 'task', role: 'audit_b', fresh: true, via: 'auto' as const };
  expect(() => assertLaunchStateGate(request, { task_id: 'task', workflow_snapshot: snapshot, workflow_digest: snapshot.digest, status: 'second', waiting_for: 'agent:audit_b', state_properties: snapshot.states.custom!.second! })).not.toThrow();
  expect(() => assertLaunchStateGate({ ...request, role: 'unknown' }, { task_id: 'task', workflow_snapshot: snapshot, workflow_digest: snapshot.digest, waiting_for: 'agent:unknown' })).toThrow('unknown task workflow role');
});

it('serializes explicit legacy freeze and append without losing either metadata or the new record', async () => {
  const { RecordIO } = await import('../../../src/hub/store/record-io.js');
  const a = await store.createTask({ title: 'concurrent legacy', description: 'actual scope', creator: 'human', role: 'human', flow: 'full' });
  const file = path.join(root, 'tasks', a.task_id, 'meta.json');
  const meta = JSON.parse(await readFile(file, 'utf8')); delete meta.workflow_snapshot; delete meta.workflow_snapshot_ref;
  await writeFile(file, JSON.stringify(meta));
  let entered!: () => void, release!: () => void;
  const observed = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const original = RecordIO.prototype.writeMeta;
  const spy = vi.spyOn(RecordIO.prototype, 'writeMeta').mockImplementation(async function (this: InstanceType<typeof RecordIO>, id, value) {
    if (id === a.task_id && value.workflow_snapshot_ref && value.version === 0) { entered(); await gate; }
    return original.call(this, id, value);
  });
  const freezing = store.freezeExisting();
  await observed;
  const publishing = append(a.task_id, 'architect', 'design');
  release();
  try {
    expect((await freezing).frozen).toEqual([a.task_id]);
    expect((await publishing).version).toBe(1);
    const task = await new Store(root).readTask(a.task_id);
    expect(task.versions).toHaveLength(1); expect(task.status).toBe('implementing');
    expect(task.workflow_snapshot).toBeDefined();
  } finally { release(); spy.mockRestore(); }
});

function serialRevision(): WorkflowDeclaration {
  return { protocol_version: 1, id: 'serial', roles: ['builder', 'refiner', 'auditor'].map(id => ({ id, name: id, skill: `jobs/${id}.md`, default_route: id })),
    flows: [{ id: 'custom', start: 'build', exception_gate: 'gate', nodes: {
      build: { kind: 'work', role: 'builder', deliver: ['code_changes'], next: 'refine' },
      refine: { kind: 'work', role: 'refiner', deliver: ['revision'], next: 'audit' },
      audit: { kind: 'review', role: 'auditor', after: ['refine'], outcomes: { pass: 'gate', blocked_external: 'gate', fail_code: 'refine', fail_design: { human: 'gate' } }, withdraw: { role: 'refiner', to: 'refine' } },
      gate: { kind: 'gate', approve: 'done', reject: 'refine' }, done: { kind: 'closed' },
    } }] };
}
const fixtureFields = { summary: 'Verified work', body: 'Actual verification. No source changes in this fixture.', code_changed: false, no_code_reason: 'No source changes in this fixture.' };
async function intent(id: string, role: string, actionIntent: string, type: string, outcome?: string, ref?: number, reader = store) {
  const task = await reader.readTask(id), guidance = task.publication_guidance!;
  const action = guidance.by_role[role]!.actions.find(a => a.intent === actionIntent && a.content_type === type && (outcome === undefined || a.fields.verdict === outcome) && (ref === undefined || a.fields.ref_version === ref))!;
  expect(action, `${role}/${actionIntent}/${type}`).toBeDefined();
  expect(action.availability).not.toBe('blocked');
  return reader.publishIntent({ task_id: id, role, intent: actionIntent, targets: [action.id], ...(outcome ? { outcome } : {}),
    fields: type === 'revision' || type === 'code_changes' ? fixtureFields : { summary: fixtureFields.summary, body: fixtureFields.body },
    expected_version: guidance.basis_version, catalog_version: guidance.catalog_version });
}
async function consistentProjection(id: string) {
  const { publicationGuidance } = await import('../../../src/hub/publication-guidance.js');
  const task = await store.readTask(id), snapshot = task.workflow_snapshot!, compiled = snapshotCatalog(snapshot);
  const expected = projectRecordRelations(compiled, initialRelations(compiled, snapshot.flow), task.versions);
  const lint = foldWithLint(initialCursor(snapshot.flow, snapshot), task.versions, snapshot.flow, task.description, snapshot);
  expect(publicationGuidance(compiled, expected, lint.warnings)).toEqual(task.publication_guidance);
  for (let cut = 0; cut <= task.versions.length; cut++) {
    const prefix = projectRecordRelations(compiled, initialRelations(compiled, snapshot.flow), task.versions.slice(0, cut));
    expect(projectRecordRelations(compiled, prefix, task.versions.slice(cut))).toEqual(expected);
    for (const reader of [store, new Store(root)]) {
      const increment = await reader.readTask(id, cut + 1);
      expect(increment.status).toBe(task.status);
      expect(increment.publication_guidance).toEqual(task.publication_guidance);
    }
  }
  return expected;
}

it.each([false, true])('offers a forward revision delivery and an executable review (explicit predecessor ref=%s)', async explicitRef => {
  await source(serialRevision());
  const { task_id: id } = await store.createTask(input(`serial ${explicitRef}`));
  await append(id, 'builder', 'code_changes');
  const before = await store.readTask(id);
  expect(before.status).toBe('refine');
  expect(before.publication_guidance!.by_role.refiner!.pending_returns).toEqual([]);
  expect(before.publication_guidance!.by_role.refiner!.actions.some(a => a.intent === 'deliver' && a.content_type === 'revision' && a.availability !== 'blocked')).toBe(true);
  await consistentProjection(id);
  if (explicitRef) await append(id, 'refiner', 'revision', { ref_version: 1 });
  else await intent(id, 'refiner', 'deliver', 'revision');
  const projected = await consistentProjection(id);
  expect(projected.diagnostics).toEqual(explicitRef ? [expect.objectContaining({ code: 'REFERENCE_COMPLETED', source_version: 2 })] : []);
  expect(projected.deliveries.map(d => d.version)).toEqual([1, 2]);
  const reviewing = await store.readTask(id);
  expect(reviewing.publication_guidance!.by_role.auditor!.actions.filter(a => a.intent === 'evaluate').every(a => a.fields.ref_version === 2 && a.availability !== 'blocked')).toBe(true);
  expect((await intent(id, 'auditor', 'evaluate', 'review', 'pass', undefined, explicitRef ? new Store(root) : store)).status).toBe('gate');
  await consistentProjection(id);
});

it('supports forward revision at the initial position even when no frozen form declares deliver intent', async () => {
  const declaration = serialRevision();
  declaration.roles = declaration.roles.filter(r => r.id !== 'builder');
  declaration.flows[0]!.start = 'refine'; delete declaration.flows[0]!.nodes.build;
  await source(declaration);
  const { task_id: id } = await store.createTask(input('start with revision'));
  await intent(id, 'refiner', 'deliver', 'revision');
  expect((await consistentProjection(id)).diagnostics).toEqual([]);
  expect((await intent(id, 'auditor', 'evaluate', 'review', 'pass')).status).toBe('gate');
});

it.each([false, true])('registers full initial revision without a historical return (explicit ref=%s)', async explicitRef => {
  const { task_id: id } = await store.createTask({ title: `full first revision ${explicitRef}`, description: 'actual scope', creator: 'human', role: 'human', flow: 'full' });
  await append(id, 'architect', 'design');
  await consistentProjection(id);
  if (explicitRef) await append(id, 'executor', 'revision', { ref_version: 1 });
  else await intent(id, 'executor', 'deliver', 'revision');
  expect((await consistentProjection(id)).diagnostics).toEqual(explicitRef ? [expect.objectContaining({ code: 'REFERENCE_COMPLETED', source_version: 2 })] : []);
  await intent(id, 'reviewer', 'evaluate', 'review', 'pass', undefined, explicitRef ? new Store(root) : store);
  await consistentProjection(id);
});

it.each(['fail_code', 'reject', 'withdraw'] as const)('keeps a genuine %s return tied to its source rather than offering forward revision', async returning => {
  await source(serialRevision());
  const { task_id: id } = await store.createTask(input(`real return ${returning}`));
  await append(id, 'builder', 'code_changes'); await intent(id, 'refiner', 'deliver', 'revision');
  if (returning === 'fail_code') await intent(id, 'auditor', 'evaluate', 'review', 'fail_code');
  else if (returning === 'withdraw') await intent(id, 'refiner', 'withdraw', 'note');
  else { await intent(id, 'auditor', 'evaluate', 'review', 'pass'); await append(id, 'human', 'decision', { decision: 'reject' }); }
  const task = await store.readTask(id), version = task.versions.at(-1)!.version;
  const actions = task.publication_guidance!.by_role.refiner!.actions;
  expect(actions.some(a => a.intent === 'deliver' && a.content_type === 'revision')).toBe(false);
  expect(actions.filter(a => a.intent === 'respond').map(a => a.fields.ref_version)).toEqual([version]);
  await consistentProjection(id);
  const result = await intent(id, 'refiner', 'respond', 'revision', undefined, version);
  const projected = await consistentProjection(id);
  expect(projected.obligations[0]).toMatchObject({ source_version: version, response_version: result.version });
  expect(projected.deliveries.at(-1)!.version).toBe(result.version);
  await intent(id, 'auditor', 'evaluate', 'review', 'pass');
});

it('completes forward and return references while preserving author and duplicate gaps across replay', async () => {
  await source(serialRevision());
  for (const bad of ['author', 'reference', 'missing return ref', 'wrong return ref'] as const) {
    const { task_id: id } = await store.createTask(input(`invalid ${bad}`));
    await append(id, 'builder', 'code_changes');
    if (bad.includes('return')) { await intent(id, 'refiner', 'deliver', 'revision'); await intent(id, 'auditor', 'evaluate', 'review', 'fail_code'); }
    else await append(id, 'builder', 'note');
    await append(id, bad === 'author' ? 'unknown' : 'refiner', 'revision', bad === 'reference' ? { ref_version: 2 } : bad === 'wrong return ref' ? { ref_version: 1 } : {});
    const projected = await consistentProjection(id);
    const read = await store.readTask(id);
    const assessments = read.publication_guidance!.by_role.auditor!.actions.filter(a => a.intent === 'evaluate');
    expect(assessments).toHaveLength(4);
    if (bad === 'author') {
      expect(projected.chain).toBeUndefined();
      expect(assessments.every(a => a.availability === 'blocked' && a.fields.ref_version === undefined)).toBe(true);
    } else {
      const version = read.versions.at(-1)!.version;
      expect(projected.chain).toEqual({ delivery: version, predecessor: version, position: 'audit' });
      expect(projected.diagnostics).toEqual([expect.objectContaining({ code: 'REFERENCE_COMPLETED', source_version: version })]);
      expect(assessments.every(a => a.availability !== 'blocked' && a.fields.ref_version === version)).toBe(true);
      if (bad.includes('return')) expect(projected.obligations[0]!.response_version).toBe(version);
    }
  }
  const snapshot = await loadWorkflowSnapshot(root, { path: 'workflow.json' }, 'custom'), compiled = snapshotCatalog(snapshot);
  const records = [record(1, 'builder', 'code_changes'), record(1, 'builder', 'code_changes'), record(2, 'refiner', 'revision', { ref_version: 1 })];
  const full = projectRecordRelations(compiled, initialRelations(compiled, 'custom'), records);
  expect(full.chain).toBeUndefined(); expect(full.deliveries).toEqual([]);
  for (let cut = 0; cut <= records.length; cut++) expect(projectRecordRelations(compiled, projectRecordRelations(compiled, initialRelations(compiled, 'custom'), records.slice(0, cut)), records.slice(cut))).toEqual(full);
});

it('retains the fail_design followup response after the design delivery', async () => {
  const { task_id: id } = await store.createTask({ title: 'full design return', description: 'actual scope', creator: 'human', role: 'human', flow: 'full' });
  await append(id, 'architect', 'design'); await append(id, 'executor', 'code_changes');
  await intent(id, 'reviewer', 'evaluate', 'review', 'fail_design');
  await intent(id, 'architect', 'respond', 'design', undefined, 3);
  const task = await store.readTask(id);
  expect(task.publication_guidance!.by_role.executor!.actions.filter(a => a.intent === 'respond').map(a => a.fields.ref_version)).toEqual([3]);
  await intent(id, 'executor', 'respond', 'revision', undefined, 3);
  const projected = await consistentProjection(id);
  expect(projected.obligations.map(o => o.response_version)).toEqual([4, 5]);
  await intent(id, 'reviewer', 'evaluate', 'review', 'pass');
});

it.each(['warm', 'cold'] as const)('preserves a valid proposal followup reference through %s publishIntent and replay', async mode => {
  const declaration: WorkflowDeclaration = {
    protocol_version: 1, id: 'proposal-followup',
    roles: ['author', 'rewriter', 'reviewer'].map(id => ({ id, name: id, skill: `jobs/${id}.md`, default_route: id })),
    flows: [{ id: 'custom', start: 'draft', exception_gate: 'gate', nodes: {
      draft: { kind: 'work', role: 'author', deliver: ['design'], next: 'assess' },
      assess: { kind: 'review', role: 'reviewer', after: ['draft'], outcomes: {
        pass: 'gate', blocked_external: 'gate', fail_code: { human: 'gate' }, fail_design: 'redesign',
      } },
      redesign: { kind: 'work', role: 'rewriter', deliver: ['design'], next: 'followup' },
      followup: { kind: 'work', role: 'author', deliver: ['design'], next: 'gate' },
      gate: { kind: 'gate', approve: 'done', reject: 'redesign' }, done: { kind: 'closed' },
    } }],
  };
  await source(declaration);
  const { task_id: id } = await store.createTask(input(`proposal followup ${mode}`));
  await append(id, 'author', 'design');
  await intent(id, 'reviewer', 'evaluate', 'review', 'fail_design');
  const returned = await consistentProjection(id);
  expect(returned.obligations.map(o => [o.recipient_role, o.disposition])).toEqual([
    ['rewriter', 'pending'], ['author', 'waiting_dependency'],
  ]);
  await intent(id, 'rewriter', 'respond', 'design', undefined, 2);
  const entering = await consistentProjection(id);
  expect(entering.work_entry).toEqual({ kind: 'forward', source_version: 3 });
  expect(entering.obligations[1]).toMatchObject({ source_version: 2, disposition: 'pending' });
  const publisher = mode === 'warm' ? store : new Store(root);
  const before = await publisher.readTask(id), snapshot = before.workflow_snapshot!;
  expect(snapshot.catalog.forms.filter(form =>
    form.family === 'proposal' && form.authors.includes('author') &&
    snapshot.catalog.form_positions[form.id]?.position === 'followup').map(form => form.phase).sort()).toEqual(['initial', 'response']);
  const action = before.publication_guidance!.by_role.author!.actions.find(a => a.intent === 'respond')!;
  expect(action).toMatchObject({ availability: 'needs_input', fields: { ref_version: 2 }, references: [{ version: 2 }] });
  const result = await intent(id, 'author', 'respond', 'design', undefined, 2, publisher);
  expect(result).toMatchObject({ version: 4, status: 'gate' });
  const file = path.join(root, 'tasks', id, 'v004.design.json'), bytes = await readFile(file);
  for (const reader of [store, new Store(root)]) {
    const task = await reader.readTask(id), compiled = snapshotCatalog(task.workflow_snapshot!);
    const relations = projectRecordRelations(compiled, initialRelations(compiled, 'custom'), task.versions);
    expect(relations.obligations.map(o => [o.recipient_role, o.response_version, o.disposition])).toEqual([
      ['rewriter', 3, 'responded'], ['author', 4, 'responded'],
    ]);
    expect(relations.diagnostics).toEqual([]);
    const delivery = relations.deliveries.find(d => d.version === 4)!;
    expect(compiled.catalog.forms.find(form => form.id === delivery.form_id)!.phase).toBe('response');
    expect(task.versions[3]!.payload.ref_version).toBe(2);
    expect(task.publication_guidance!.by_role.author!.pending_returns).toEqual([]);
    expect(await readFile(file)).toEqual(bytes);
  }
  expect((await consistentProjection(id)).diagnostics).toEqual([]);
});


it('returns an executable repair sheet using only renamed workflow positions and roles', async () => {
  const declaration = scenario(); declaration.id = 'renamed'; declaration.flows = [declaration.flows[0]!];
  const roleNames: Record<string, string> = { architect: 'planner', executor: 'builder', reviewer: 'auditor' };
  const positions: Record<string, string> = { designing: 'planning', implementing: 'building', reviewing: 'auditing', revising: 'repairing', pending_approval: 'gate', closed: 'done' };
  for (const role of declaration.roles) role.id = roleNames[role.id]!;
  const flow = declaration.flows[0]!; flow.id = 'custom'; flow.start = positions[flow.start]!; flow.exception_gate = positions[flow.exception_gate]!;
  flow.nodes = Object.fromEntries(Object.entries(flow.nodes).map(([id, node]) => {
    if (node.kind === 'work') { node.role = roleNames[node.role]!; node.next = positions[node.next]!; }
    else if (node.kind === 'review') {
      node.role = roleNames[node.role]!; node.after = node.after.map(id => positions[id]!);
      for (const verdict of ['pass', 'blocked_external', 'fail_code', 'fail_design'] as const) {
        const destination = node.outcomes[verdict];
        node.outcomes[verdict] = typeof destination === 'string' ? positions[destination]! : { human: positions[destination.human]! };
      }
      if (node.withdraw) { node.withdraw.role = roleNames[node.withdraw.role]!; node.withdraw.to = positions[node.withdraw.to]!; }
    } else if (node.kind === 'gate') { node.approve = positions[node.approve]!; node.reject = positions[node.reject]!; }
    return [positions[id]!, node];
  }));
  await source(declaration);
  const { task_id: id } = await store.createTask({ ...input('renamed repair'), description: '## 验收场景\n1. The actual result works' });
  await append(id, 'planner', 'design'); await append(id, 'builder', 'code_changes');
  await append(id, 'auditor', 'review', { verdict: 'fail_design', ref_version: 2, body: '## 超出规格的改动\n无', exit_conditions: [{ id: 1, verdict: '不满足', evidence: 'The actual implementation needs a design correction.' }] });
  await append(id, 'planner', 'design', { ref_version: 3 });
  const wrong = await append(id, 'builder', 'code_changes');
  const warning = wrong.warnings!.find(w => w.code === 'EXPECTED_REVISION')!;
  expect(warning.supportedFixes![0]).toMatchObject({ record: { role: 'builder', content_type: 'revision', ref_version: 3 },
    instruction: '若已在 auditing，先追加 builder 非 ack note 收回交付；在 building/repairing 追加 revision，不改写原记录。' });
  expect(warning.supportedFixes![0]!.instruction).not.toMatch(/reviewing|implementing|revising|executor/);
  await consistentProjection(id);
  await intent(id, 'builder', 'withdraw', 'note');
  const task = await store.readTask(id), guidance = task.publication_guidance!;
  const responses = guidance.by_role.builder!.actions.filter(a => a.intent === 'respond');
  const primary = responses.find(a => a.fields.ref_version === 3)!;
  expect(responses.map(a => a.fields.ref_version).sort()).toEqual([3, 6]);
  const repaired = await store.publishIntent({ task_id: id, role: 'builder', intent: 'respond', targets: [primary.id],
    fields: fixtureFields, expected_version: guidance.basis_version, catalog_version: guidance.catalog_version });
  expect(repaired.status).toBe('auditing'); expect(repaired.warnings ?? []).toEqual([]);
  const projected = await consistentProjection(id);
  expect(projected.obligations.find(o => o.source_version === 3 && o.recipient_role === 'builder')!.response_version).toBe(repaired.version);
  expect(projected.deliveries.at(-1)!.version).toBe(repaired.version);
});

function reviewedRevision(): WorkflowDeclaration {
  const declaration = serialRevision(); declaration.id = 'review-before-revision';
  declaration.roles.push({ id: 'checker', name: 'checker', skill: 'jobs/checker.md', default_route: 'checker' });
  const nodes = declaration.flows[0]!.nodes;
  nodes.build = { kind: 'work', role: 'builder', deliver: ['code_changes', 'revision'], next: 'check' };
  nodes.check = { kind: 'review', role: 'checker', after: ['build'], outcomes: { pass: 'refine', blocked_external: 'refine', fail_code: 'build', fail_design: { human: 'gate' } }, withdraw: { role: 'builder', to: 'build' } };
  return declaration;
}

it.each(['pass', 'blocked_external'] as const)('continues from normal review %s to revision work in warm, cold and explicit-ref paths', async outcome => {
  await source(reviewedRevision());
  for (const mode of ['warm', 'cold', 'explicit'] as const) {
    const { task_id: id, workflow_digest: digest } = await store.createTask(input(`review work ${outcome} ${mode}`));
    const reader = mode === 'cold' ? new Store(root) : store;
    await append(id, 'builder', 'code_changes');
    await intent(id, 'checker', 'evaluate', 'review', outcome, undefined, reader);
    const entering = await consistentProjection(id);
    expect(entering.work_entry).toEqual({ kind: 'forward', source_version: 2 });
    expect(entering.diagnostics).toEqual([]);
    const task = await reader.readTask(id);
    expect(task.status).toBe('refine');
    expect(task.publication_guidance!.by_role.refiner!.pending_returns).toEqual([]);
    expect(task.publication_guidance!.by_role.refiner!.actions.some(a => a.intent === 'deliver' && a.content_type === 'revision' && a.availability !== 'blocked')).toBe(true);
    if (mode === 'explicit') await append(id, 'refiner', 'revision', { ref_version: 2 });
    else await intent(id, 'refiner', 'deliver', 'revision', undefined, undefined, reader);
    const refined = await consistentProjection(id);
    expect(refined.deliveries.map(d => d.version)).toEqual([1, 3]);
    expect(refined.diagnostics).toEqual(mode === 'explicit' ? [expect.objectContaining({ code: 'REFERENCE_COMPLETED', source_version: 3 })] : []);
    const reviewing = await reader.readTask(id);
    expect(reviewing.workflow_digest).toBe(digest);
    const assessments = reviewing.publication_guidance!.by_role.auditor!.actions.filter(a => a.intent === 'evaluate');
    expect(assessments).toHaveLength(4);
    expect(assessments.every(a => a.fields.ref_version === 3 && a.availability !== 'blocked')).toBe(true);
    expect((await intent(id, 'auditor', 'evaluate', 'review', 'pass', undefined, reader)).status).toBe('gate');
    await consistentProjection(id);
  }
});

it.each(['pass', 'blocked_external'] as const)('completes unique %s review references while preserving invalid authors and duplicates', async outcome => {
  await source(reviewedRevision());
  for (const bad of ['author', 'missing reference', 'wrong reference'] as const) {
    const { task_id: id } = await store.createTask(input(`bad success ${outcome} ${bad}`));
    await append(id, 'builder', 'code_changes');
    if (bad === 'wrong reference') await append(id, 'human', 'note');
    await append(id, bad === 'author' ? 'unknown' : 'checker', 'review', { verdict: outcome,
      ...(bad === 'missing reference' ? {} : { ref_version: bad === 'wrong reference' ? 2 : 1 }) });
    const entering = await consistentProjection(id);
    const completed = bad !== 'author';
    expect(entering.work_entry!.kind).toBe(completed ? 'forward' : 'unknown');
    if (completed) expect(entering.diagnostics).toEqual([expect.objectContaining({ code: 'REFERENCE_COMPLETED', source_version: entering.basis_version })]);
    const task = await store.readTask(id);
    expect(task.publication_guidance!.by_role.refiner!.actions.some(a => a.intent === 'deliver')).toBe(completed);
    await append(id, 'refiner', 'revision');
    const projected = await consistentProjection(id);
    const version = entering.basis_version + 1;
    expect(projected.deliveries.map(d => d.version)).toEqual(completed ? [1, version] : [1]);
    if (completed) expect(projected.chain).toEqual({ delivery: version, predecessor: version, position: 'audit' });
    else expect(projected.chain).toBeUndefined();
    const reviewing = await store.readTask(id);
    const assessments = reviewing.publication_guidance!.by_role.auditor!.actions.filter(a => a.intent === 'evaluate');
    expect(assessments).toHaveLength(4);
    expect(assessments.every(a => completed
      ? a.availability !== 'blocked' && a.fields.ref_version === version
      : a.availability === 'blocked' && a.fields.ref_version === undefined)).toBe(true);
  }
  const snapshot = await loadWorkflowSnapshot(root, { path: 'workflow.json' }, 'custom'), compiled = snapshotCatalog(snapshot);
  const records = [record(1, 'builder', 'code_changes'), record(2, 'checker', 'review', { verdict: outcome, ref_version: 1 }), record(2, 'checker', 'review', { verdict: outcome, ref_version: 1 }), record(3, 'refiner', 'revision')];
  const expected = projectRecordRelations(compiled, initialRelations(compiled, 'custom'), records);
  expect(expected.work_entry?.kind).not.toBe('forward');
  expect(expected.reviews ?? []).toEqual([]);
  expect(expected.deliveries.map(d => d.version)).toEqual([1]); expect(expected.chain).toBeUndefined();
  for (let cut = 0; cut <= records.length; cut++) expect(projectRecordRelations(compiled, projectRecordRelations(compiled, initialRelations(compiled, 'custom'), records.slice(0, cut)), records.slice(cut))).toEqual(expected);
});

it('keeps a real checker return separate from the later successful entry', async () => {
  await source(reviewedRevision());
  const { task_id: id } = await store.createTask(input('review return then success'));
  await append(id, 'builder', 'code_changes');
  await intent(id, 'checker', 'evaluate', 'review', 'fail_code');
  expect((await consistentProjection(id)).work_entry).toEqual({ kind: 'return', source_version: 2 });
  await intent(id, 'builder', 'respond', 'revision', undefined, 2);
  await intent(id, 'checker', 'evaluate', 'review', 'pass');
  expect((await consistentProjection(id)).work_entry).toEqual({ kind: 'forward', source_version: 4 });
  await intent(id, 'refiner', 'deliver', 'revision');
  const projected = await consistentProjection(id);
  expect(projected.obligations[0]).toMatchObject({ source_version: 2, response_version: 3 });
  expect(projected.deliveries.map(d => d.version)).toEqual([1, 3, 5]);
  await intent(id, 'auditor', 'evaluate', 'review', 'pass');
});

// Carrier maintenance uses disposable fixtures only; no live Hub migration.
describe('content-addressed snapshot carriers', () => {
  const metaFile = (id: string) => path.join(root, 'tasks', id, 'meta.json');
  const metaOf = async (id: string) => JSON.parse(await readFile(metaFile(id), 'utf8'));
  const blobFile = (digest: string) => path.join(root, 'workflow-snapshots', 'sha256', `${digest}.json`);
  async function bytes(id: string) {
    const result: Record<string, string> = {};
    for (const name of (await readdir(path.join(root, 'tasks', id))).sort()) {
      if (name !== 'meta.json') result[name] = (await readFile(path.join(root, 'tasks', id, name))).toString('base64');
    }
    return result;
  }
  it.each(['full', 'direct', 'solo', 'design', 'custom'])('keeps full/turn/records/intent/list/state identical through %s round trips', async flow => {
    if (flow === 'custom') await source();
    const created = await store.createTask({ title: `carrier ${flow}`, description: 'actual scope', creator: 'human', role: 'human', flow,
      ...(flow === 'custom' ? { workflow: { path: 'workflow.json' }, cast: { audit_b: 'actual-command' } } : {}) });
    const id = created.task_id;
    const disk = await metaOf(id);
    expect(disk.workflow_snapshot).toBeUndefined();
    expect(disk.workflow_snapshot_ref).toEqual({ storage_version: 1, digest: created.workflow_digest });
    expect(Buffer.byteLength(JSON.stringify(disk))).toBeLessThan(3000);
    const full = await store.readTask(id);
    const role = flow === 'design' || flow === 'full' || flow === 'custom' ? 'architect' : 'executor';
    const guidance = full.publication_guidance!;
    const action = guidance.by_role[role]!.actions.find(a => a.intent === 'deliver')!;
    await store.publishIntent({ task_id: id, role, intent: 'deliver', targets: [action.id], expected_version: guidance.basis_version, catalog_version: guidance.catalog_version,
      fields: { summary: 'actual delivery', body: 'actual evidence', ...(role === 'executor' ? { code_changed: false, no_code_reason: 'actual evidence' } : {}) } });
    expect(action).toBeDefined();
    const before = await store.readTask(id);
    const state = await store.snapshotTasks();
    const position = before.workflow_snapshot!.catalog.positions.find(p => p.flow === flow && p.node.kind === 'work')!.position;
    const turn = await store.readTask(id, undefined, { kind: 'turn', position });
    const records = await store.readTask(id, undefined, { kind: 'records', versions: [1] });
    const originalBytes = await bytes(id);
    const inline = await store.relocateSnapshots({ to: 'inline', task_id: id });
    expect(inline.failed).toEqual([]); expect(inline.converted).toHaveLength(1);
    const inlineMeta = await metaOf(id);
    expect(inlineMeta.version).toBe(disk.version + 1);
    expect(await new Store(root).readTask(id)).toEqual(before);
    expect(await store.readTask(id, undefined, { kind: 'turn', position })).toEqual(turn);
    expect(await store.readTask(id, undefined, { kind: 'records', versions: [1] })).toEqual(records);
    expect(await new Store(root).snapshotTasks()).toEqual(state);
    expect((await store.relocateSnapshots({ to: 'inline', task_id: id })).skipped).toEqual([id]);
    await store.relocateSnapshots({ to: 'refs', task_id: id });
    const roundtrip = await metaOf(id);
    const { workflow_snapshot: ignoredInline, ...restInline } = inlineMeta;
    const { workflow_snapshot_ref: ignoredRef, ...restRef } = roundtrip;
    expect(restRef).toEqual(restInline);
    expect(await bytes(id)).toEqual(originalBytes);
    expect((await store.relocateSnapshots({ to: 'refs', task_id: id })).skipped).toEqual([id]);
    expect(await new Store(root).readTask(id)).toEqual(before);
  });
  it('preserves unknown meta and all record/recovery bytes; previews write nothing', async () => {
    const a = await store.createTask({ title: 'byte fixture', description: 'scope', creator: 'human', role: 'human' });
    await append(a.task_id, 'architect', 'design');
    await store.relocateSnapshots({ to: 'inline' });
    const meta = { ...await metaOf(a.task_id), future: { exact: ['x', 3] } };
    const dir = path.join(root, 'tasks', a.task_id);
    // Foreign recovery evidence is intentionally opaque to carrier conversion.
    await writeFile(path.join(dir, 'recovery.jsonl'), 'original audit bytes\r\n');
    await writeFile(path.join(dir, 'v999.note.json.recovered'), Buffer.from([0, 255, 10]));
    await writeFile(metaFile(a.task_id), JSON.stringify(meta));
    const before = await bytes(a.task_id), rawMeta = await readFile(metaFile(a.task_id));
    const objectsBefore = await readdir(path.dirname(blobFile(a.workflow_digest!)));
    await rm(blobFile(a.workflow_digest!)); // inline is independently sufficient
    const dry = await store.relocateSnapshots({ to: 'refs', dry_run: true });
    expect(dry.converted).toHaveLength(1); expect(dry.failed).toEqual([]);
    expect(await readFile(metaFile(a.task_id))).toEqual(rawMeta);
    expect(await readdir(path.dirname(blobFile(a.workflow_digest!)))).toEqual([]);
    const moved = await store.relocateSnapshots({ to: 'refs' });
    expect(moved.converted[0]!.after_bytes).toBeLessThan(moved.converted[0]!.before_bytes);
    expect(await readdir(path.dirname(blobFile(a.workflow_digest!)))).toEqual(objectsBefore);
    await store.relocateSnapshots({ to: 'inline' });
    expect(await metaOf(a.task_id)).toEqual(meta);
    expect(await bytes(a.task_id)).toEqual(before);
  });
  it('normalizes matching dual carriers, refuses conflicts, bad refs and unfrozen tasks, skips project', async () => {
    const a = await store.createTask({ title: 'dual', description: 'scope', creator: 'human', role: 'human' });
    const snapshot = (await store.readTask(a.task_id)).workflow_snapshot!;
    const meta = await metaOf(a.task_id);
    await writeFile(metaFile(a.task_id), JSON.stringify({ ...meta, workflow_snapshot: snapshot }));
    expect((await store.relocateSnapshots({ to: 'refs' })).converted).toHaveLength(1);
    const other = await loadWorkflowSnapshot(root, undefined, 'solo');
    await writeFile(metaFile(a.task_id), JSON.stringify({ ...meta, workflow_snapshot: other, flow: 'solo' }));
    const conflict = await readFile(metaFile(a.task_id));
    expect((await store.relocateSnapshots({ to: 'inline' })).failed).toHaveLength(1);
    expect(await readFile(metaFile(a.task_id))).toEqual(conflict);
    await writeFile(metaFile(a.task_id), JSON.stringify({ ...meta, workflow_snapshot_ref: { storage_version: 2, digest: '../bad' } }));
    expect((await store.relocateSnapshots({ to: 'inline' })).failed).toHaveLength(1);
    const { workflow_snapshot_ref, ...unfrozen } = meta;
    await writeFile(metaFile(a.task_id), JSON.stringify(unfrozen));
    await append('project', 'human', 'note');
    const result = await store.relocateSnapshots({ to: 'refs' });
    expect(result.failed[0]!.reason).toContain('freeze-existing'); expect(result.skipped).toEqual(['project']);
  });
  it.each(['missing', 'json', 'digest', 'unreadable'] as const)('exposes %s objects on hot/cold paths and refuses repair/refreeze without changing evidence', async damage => {
    const a = await store.createTask({ title: 'damaged object', description: 'scope', creator: 'human', role: 'human' });
    const b = await store.createTask({ title: 'shared damage', description: 'scope', creator: 'human', role: 'human' });
    const c = await store.createTask({ title: 'independent', description: 'scope', creator: 'human', role: 'human', flow: 'solo' });
    await store.snapshotTasks();
    const file = blobFile(a.workflow_digest!), original = await readFile(file);
    if (damage === 'missing') await rm(file);
    if (damage === 'json') await writeFile(file, '{broken');
    if (damage === 'digest') await writeFile(file, JSON.stringify({ ...JSON.parse(original.toString()), source: 'changed' }));
    if (damage === 'unreadable') vi.mocked(fs.open).mockImplementation(async (...args) => {
      if (args[0] === file) throw Object.assign(new Error('injected unreadable object'), { code: 'EACCES' });
      return actualFs.open(...args);
    });
    const prior = await readFile(metaFile(a.task_id));
    for (const reader of [store, new Store(root)]) {
      await expect(reader.readTask(a.task_id)).rejects.toThrow('workflow snapshot object');
      const state = await reader.snapshotTasks();
      expect(state.degraded).toEqual([a.task_id, b.task_id].sort());
      expect(state.tasks.map(t => t.task_id)).toEqual([c.task_id]);
    }
    await expect(store.repairMeta(a.task_id, {})).rejects.toThrow('workflow snapshot object');
    expect((await store.freezeExisting()).failed).toHaveLength(2);
    expect((await store.relocateSnapshots({ to: 'inline' })).failed).toHaveLength(2);
    expect(await readFile(metaFile(a.task_id))).toEqual(prior);
    if (damage === 'unreadable') vi.mocked(fs.open).mockRestore();
    await writeFile(file, original);
    expect((await store.snapshotTasks()).degraded).toEqual([]); // no negative cache across scans
  });
  it('preserves ref, custom cast and checkout through unrelated meta repair', async () => {
    await source();
    const a = await store.createTask({ ...input('ref repair'), cast: { audit_b: 'actual-agent' }, checkout: { kind: 'worktree', path: tmp } });
    const original = await store.readTask(a.task_id), meta = await metaOf(a.task_id);
    await writeFile(metaFile(a.task_id), JSON.stringify({ ...meta, title: null }));
    await expect(store.repairMeta(a.task_id, { cast: { audit_b: 'different' } })).rejects.toThrow('cannot change');
    await expect(store.repairMeta(a.task_id, { checkout: { kind: 'current' } })).rejects.toThrow('cannot change');
    await store.repairMeta(a.task_id, { title: meta.title });
    expect((await metaOf(a.task_id)).workflow_snapshot_ref).toEqual(meta.workflow_snapshot_ref);
    expect((await metaOf(a.task_id)).workflow_snapshot).toBeUndefined();
    const repaired = await store.readTask(a.task_id);
    expect(repaired.workflow_snapshot).toEqual(original.workflow_snapshot);
    expect(repaired.cast).toEqual(original.cast); expect(repaired.checkout).toEqual(original.checkout);
  });
  it('commits objects before switching meta, keeps partial successes and retries idempotently', async () => {
    const { RecordIO } = await import('../../../src/hub/store/record-io.js');
    const { WorkflowSnapshotStore } = await import('../../../src/hub/store/workflow-snapshot-store.js');
    for (const title of ['a success', 'b failure']) await store.createTask({ title, description: 'scope', creator: 'human', role: 'human' });
    await store.relocateSnapshots({ to: 'inline' });
    const before = await readFile(metaFile('b-failure'));
    const failingPut = vi.spyOn(WorkflowSnapshotStore.prototype, 'put').mockRejectedValueOnce(new Error('before object fault'));
    expect((await store.relocateSnapshots({ to: 'refs', task_id: 'b-failure' })).failed).toHaveLength(1);
    expect(await readFile(metaFile('b-failure'))).toEqual(before); failingPut.mockRestore();
    const originalWrite = RecordIO.prototype.writeMeta;
    const spy = vi.spyOn(RecordIO.prototype, 'writeMeta').mockImplementation(async function(this: InstanceType<typeof RecordIO>, id, meta) {
      if (id === 'b-failure') { expect(await readFile(blobFile(meta.workflow_snapshot_ref!.digest))).toBeDefined(); throw new Error('after object fault'); }
      return originalWrite.call(this, id, meta);
    });
    try {
      const result = await store.relocateSnapshots({ to: 'refs' });
      expect(result.converted.map(t => t.task_id)).toEqual(['a-success']); expect(result.failed[0]!.task_id).toBe('b-failure');
      expect(await readFile(metaFile('b-failure'))).toEqual(before);
    } finally { spy.mockRestore(); }
    const retried = await store.relocateSnapshots({ to: 'refs' });
    expect(retried.skipped).toEqual(['a-success']); expect(retried.converted.map(t => t.task_id)).toEqual(['b-failure']);
  });
  it('leaves inline metadata intact when exclusive object publication fails before landing', async () => {
    const a = await store.createTask({ title: 'link failure', description: 'scope', creator: 'human', role: 'human' });
    await store.relocateSnapshots({ to: 'inline' });
    const file = blobFile(a.workflow_digest!);
    await rm(file);
    const before = await readFile(metaFile(a.task_id));
    vi.mocked(fs.link).mockRejectedValueOnce(new Error('exclusive link fault'));
    const result = await store.relocateSnapshots({ to: 'refs' });
    expect(result.failed[0]!.reason).toContain('exclusive link fault');
    expect(await readFile(metaFile(a.task_id))).toEqual(before);
    expect(await readdir(path.dirname(file))).toEqual([]);
    expect((await store.readTask(a.task_id)).workflow_digest).toBe(a.workflow_digest);
  });
  it('handles concurrent same-digest puts and refuses an existing conflicting object', async () => {
    const { WorkflowSnapshotStore } = await import('../../../src/hub/store/workflow-snapshot-store.js');
    const snapshots = new WorkflowSnapshotStore(root), snapshot = await loadWorkflowSnapshot(root, undefined, 'full');
    expect(await Promise.all([snapshots.put(snapshot), snapshots.put(snapshot)])).toEqual(Array(2).fill({ storage_version: 1, digest: snapshot.digest }));
    const file = blobFile(snapshot.digest), original = await readFile(file);
    await writeFile(file, '{conflict');
    await expect(snapshots.put(snapshot)).rejects.toThrow('cannot store');
    expect(await readFile(file, 'utf8')).toBe('{conflict');
    await writeFile(file, original);
    const a = await store.createTask({ title: 'a', description: 'scope', creator: 'human', role: 'human' });
    const b = await store.createTask({ title: 'b', description: 'scope', creator: 'human', role: 'human' });
    await store.relocateSnapshots({ to: 'inline' });
    await Promise.all(['a', 'b'].map(task_id => store.relocateSnapshots({ to: 'refs', task_id })));
    expect((await metaOf(a.task_id)).workflow_snapshot_ref).toEqual((await metaOf(b.task_id)).workflow_snapshot_ref);
  });
  it('serializes carrier conversion with append and preserves the landed version on meta failure', async () => {
    const { RecordIO } = await import('../../../src/hub/store/record-io.js');
    const a = await store.createTask({ title: 'serial relocation', description: 'scope', creator: 'human', role: 'human' });
    const original = RecordIO.prototype.writeMeta;
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const spy = vi.spyOn(RecordIO.prototype, 'writeMeta').mockImplementation(async function(this: InstanceType<typeof RecordIO>, id, meta) {
      if (meta.workflow_snapshot && meta.version === 0) { enter(); await gate; }
      return original.call(this, id, meta);
    });
    const converting = store.relocateSnapshots({ to: 'inline', task_id: a.task_id });
    await entered;
    const publishing = append(a.task_id, 'architect', 'design');
    try { release(); expect((await converting).failed).toEqual([]); expect((await publishing).version).toBe(1); }
    finally { release(); spy.mockRestore(); }
    await store.relocateSnapshots({ to: 'refs' });
    const failed = vi.spyOn(RecordIO.prototype, 'writeMeta').mockRejectedValueOnce(new Error('metadata fault'));
    try { expect(await append(a.task_id, 'executor', 'code_changes')).toMatchObject({ version: 2, needs_attention: true }); }
    finally { failed.mockRestore(); }
    expect((await store.snapshotTasks()).tasks[0]!.version).toBe(2);
    expect((await append(a.task_id, 'reviewer', 'review', { verdict: 'pass', ref_version: 2 })).version).toBe(3);
    expect((await metaOf(a.task_id)).workflow_snapshot).toBeUndefined();
  });
  it('isolates returned snapshot and state objects from the trusted cache', async () => {
    const a = await store.createTask({ title: 'isolation', description: 'scope', creator: 'human', role: 'human' });
    const before = await store.readTask(a.task_id);
    // Omitted flow is normalized by the frozen snapshot, including its edges.
    const defaultEdges = (await store.listTasks())[0]!.workflow_edges;
    expect(defaultEdges).toContainEqual(expect.objectContaining({flow:'full',position:'designing',to:'implementing',to_properties:expect.objectContaining({kind:'implementation'})}));
    const exposed = await store.readTask(a.task_id);
    Object.assign(exposed.workflow_snapshot!.roles[0]!, { skill_body: 'tampered' });
    Object.assign(exposed.state_properties!, { waiting_for: 'none' });
    await store.relocateSnapshots({ to: 'inline', task_id: a.task_id });
    expect((await store.listTasks())[0]!.workflow_edges).toEqual(defaultEdges);
    await store.relocateSnapshots({ to: 'refs', task_id: a.task_id });
    const { task_id: explicit } = await store.createTask({ title: 'explicit full isolation', description: 'scope', creator: 'human', role: 'human', flow: 'full' });
    const list = await store.listTasks(); list.find(t => t.task_id === explicit)!.workflow_edges![0]!.id = 'tampered';
    Object.assign(list.find(t => t.task_id === explicit)!.workflow_edges!.find(edge => edge.to === 'implementing')!.to_properties!, {kind:'closed'});
    expect(await store.readTask(a.task_id)).toEqual(before);
    expect((await store.listTasks()).find(t => t.task_id === explicit)!.workflow_edges![0]!.id).not.toBe('tampered');
    expect((await store.listTasks()).find(t => t.task_id === explicit)!.workflow_edges!.find(edge => edge.to === 'implementing')!.to_properties!.kind).toBe('implementation');
  });
});
