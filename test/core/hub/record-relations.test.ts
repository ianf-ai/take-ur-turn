import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { COMPILED_CATALOG as compiled, describeProtocol } from '../../../src/hub/catalog-protocol.js';
import { compileCatalog } from '../../../src/hub/record-catalog.js';
import { authorsForBinding } from '../../../src/hub/catalog-authors.js';
import { initialRelations, projectRecordRelations, RuleReturnTargetProvider, type RelationRecord, type ReturnTargetProvider } from '../../../src/hub/record-relations.js';
import { publicationGuidance, projectGuidance } from '../../../src/hub/publication-guidance.js';
import { renderGuidance } from '../../../src/core/cli/render-guidance.js';
import { compile, validateWorkflow } from '../../../src/hub/workflow-compiler.js';
import { snapshotCatalog, snapshotDigest } from '../../../src/hub/workflow-snapshot.js';
import { selectTurnView } from '../../../src/hub/read-view.js';
import { resolveIntent } from '../../../src/hub/publish-intent.js';
import { Store } from '../../../src/hub/store.js';
import { custom, record, scenario } from './workflow-fixtures.js';
import type { CatalogMachine, RecordCatalog } from '../../../src/protocol/record-catalog.js';
import type { WorkflowDeclaration } from '../../../src/protocol/workflow.js';

const r = (version: number, role: string, content_type: string, payload: Record<string, unknown> = {}): RelationRecord => ({ version, role, content_type, payload: { summary: `source ${version}`, body: 'Real evidence', ...payload } });
const code = r(1, 'executor', 'code_changes');
const fail = r(2, 'reviewer', 'review', { verdict: 'fail_code', ref_version: 1 });
const replay = (records: RelationRecord[], flow = 'direct', provider?: ReturnTargetProvider) => projectRecordRelations(compiled, initialRelations(compiled, flow), records, provider);
const work = (records: RelationRecord[], flow = 'direct') => publicationGuidance(compiled, replay(records, flow));

function frozenWorld(records: RelationRecord[], flow = 'direct', input: WorkflowDeclaration = scenario()) {
  const declaration = validateWorkflow(input).declaration;
  const lowered = compile(declaration);
  const data = {
    ...lowered, catalog: {
      ...lowered.catalog, intent_parameters: compiled.catalog.intent_parameters!,
      forms: lowered.catalog.forms.map(form => form.code_evidence ? {
        ...form, fields: [...form.fields, 'input.code_changed', 'input.no_code_reason'],
        code_evidence: { changed: 'code_changed', reason: 'no_code_reason' },
      } : form),
    },
    workflow_protocol_version: 1 as const, id: declaration.id, flow, declaration,
    roles: declaration.roles.map(role => ({ ...role, skill_body: 'fixture skill', skill_source: role.skill })),
    source: 'test declaration',
  };
  const workflow = { ...data, digest: snapshotDigest(data) }, catalog = snapshotCatalog(workflow);
  const relations = projectRecordRelations(catalog, initialRelations(catalog, flow), records);
  const guidance = publicationGuidance(catalog, relations);
  return {
    catalog, relations, guidance,
    view: (position = relations.status) => selectTurnView({
      scope: 'task', position, relations, publication_guidance: guidance,
      snapshot: {
        task_id: 'test', title: 'reference completion', description: 'actual scope', flow,
        status: relations.status, versions: records.map(item => record(item.version, item.role, item.content_type, { ...item.payload })),
        workflow_snapshot: workflow,
      },
    }),
  };
}

describe('unambiguous reference completion', () => {
  it('replays direct v8 into a reviewable chain without rewriting original bytes', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'tut-reference-'));
    try {
      const store = new Store(root);
      const { task_id } = await store.createTask({ title: 'direct reference', description: 'actual scope', creator: 'human', role: 'human', flow: 'direct' });
      for (let v = 1; v <= 7; v++) await store.append(task_id, record(v, 'human', 'note'));
      await store.append(task_id, record(8, 'executor', 'code_changes', { ref_version: 1 }));
      const file = path.join(root, 'tasks', task_id, 'v008.code_changes.json');
      const bytes = await readFile(file);
      for (const reader of [store, new Store(root)]) {
        const task = await reader.readTask(task_id), snapshot = task.workflow_snapshot!;
        const catalog = snapshotCatalog(snapshot);
        const relations = projectRecordRelations(catalog, initialRelations(catalog, 'direct'), task.versions);
        expect(relations.chain).toEqual({ delivery: 8, predecessor: 8, position: 'reviewing' });
        expect(relations.diagnostics).toEqual([expect.objectContaining({ code: 'REFERENCE_COMPLETED', source_version: 8 })]);
        expect(relations.diagnostics[0]!.explanation).toContain('作者值=1，机器值=undefined');
        const turn = await reader.readTask(task_id, undefined, { kind: 'turn', position: 'reviewing' });
        expect(turn.quality).toBe('complete'); expect(turn.needs_context).toEqual([]);
        const actions = turn.publication_guidance_view.by_role.reviewer!.actions.filter(action => action.intent === 'evaluate');
        expect(actions).toHaveLength(4);
        expect(actions.every(action => action.fields.ref_version === 8 && action.references[0]!.version === 8)).toBe(true);
        expect(turn.versions.find(item => item.version === 8)!.payload.ref_version).toBe(1);
        expect(await readFile(file)).toEqual(bytes);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([undefined, 1, 3, 99, 2.5, '2', null])('uses the return entry for revision ref=%s before validating inputs', ref => {
    const records = [code, fail, r(3, 'executor', 'revision', ref === undefined ? {} : { ref_version: ref })];
    const original = JSON.stringify(records);
    const { catalog, relations, guidance, view } = frozenWorld(records);
    expect(relations.chain).toEqual({ delivery: 3, predecessor: 3, position: 'reviewing' });
    expect(relations.obligations[0]).toMatchObject({ response_version: 3, disposition: 'responded' });
    expect(relations.diagnostics.map(d => [d.code, d.source_version])).toEqual([['REFERENCE_COMPLETED', 3]]);
    const actions = guidance.by_role.reviewer!.actions.filter(action => action.intent === 'evaluate');
    expect(actions).toHaveLength(4); expect(actions.every(action => action.fields.ref_version === 3)).toBe(true);
    expect(view().record_index.find(item => item.version === 2)!.relations).toContainEqual({ kind: 'responded_by', version: 3 });
    expect(JSON.stringify(records)).toBe(original);
    expect(JSON.stringify(relations.sources[3]!.record)).toBe(JSON.stringify(records[2]));
    for (let cut = 0; cut <= records.length; cut++) {
      const prefix = projectRecordRelations(catalog, initialRelations(catalog, 'direct'), records.slice(0, cut));
      expect(projectRecordRelations(catalog, prefix, records.slice(cut))).toEqual(relations);
    }
  });

  it.each(['pass', 'fail_code'] as const)('binds missing and wrong reviews before applying %s', verdict => {
    for (const ref of [undefined, 2, 3, 99, '1']) {
      const { relations, view } = frozenWorld([code, r(2, 'human', 'note'), r(3, 'reviewer', 'review', { verdict, ...(ref === undefined ? {} : { ref_version: ref }) })]);
      expect(relations.status).toBe(verdict === 'pass' ? 'pending_approval' : 'revising');
      expect(relations.reviews).toEqual([{ version: 3, position: 'reviewing', subject: 1, delivery: 1, read_reviews: [] }]);
      expect(relations.deliveries[0]!.review_versions).toEqual([3]);
      expect(relations.diagnostics.map(d => d.code)).toEqual(['REFERENCE_COMPLETED']);
      if (verdict === 'fail_code') {
        const turn = view();
        expect(turn.versions.map(item => item.version)).toEqual([1, 2, 3]);
        expect(turn.record_index[0]!.relations).toContainEqual({ kind: 'returned', source_version: 3 });
      }
    }
  });

  it('uses the previous review when that is the frozen review subject', () => {
    const { relations, guidance } = frozenWorld([
      r(1, 'architect', 'design'), r(2, 'executor', 'code_changes'),
      r(3, 'reviewer', 'review', { verdict: 'pass' }), r(4, 'audit_b', 'review', { verdict: 'fail_code', ref_version: 2 }),
    ], 'custom', custom('previous'));
    expect(relations.reviews!.map(review => review.subject)).toEqual([2, 3]);
    expect(relations.obligations[0]!.source_version).toBe(4);
    expect(guidance.by_role.executor!.actions.find(action => action.intent === 'respond')!.fields.ref_version).toBe(4);
  });

  it('leaves a missing review chain and multiple possible returns unresolved', () => {
    const unknown = frozenWorld([r(1, 'executor', 'code_changes', { body: '' }), r(2, 'reviewer', 'review', { verdict: 'fail_code' })]);
    expect(unknown.relations.reviews ?? []).toEqual([]);
    expect(unknown.relations.diagnostics.map(d => d.code)).toContain('UNKNOWN_DELIVERY');
    expect(unknown.relations.diagnostics.some(d => d.source_version === 2 && d.code === 'REFERENCE_COMPLETED')).toBe(false);

    const records = [code, fail, r(3, 'executor', 'revision', { body: '' }), r(4, 'reviewer', 'review', { verdict: 'fail_code' }), r(5, 'executor', 'revision')];
    const { relations } = frozenWorld(records);
    expect(relations.obligations.map(o => o.response_version)).toEqual([undefined, undefined]);
    expect(relations.chain).toBeUndefined();
    expect(relations.diagnostics.some(d => d.source_version === 5 && d.code === 'REFERENCE_COMPLETED')).toBe(false);
  });

  it('does not change canonical intent construction or add completion diagnostics to it', () => {
    for (const records of [[], [code, fail], [code]]) {
      const { catalog, relations, guidance } = frozenWorld(records);
      const intent = records.length === 0 ? 'deliver' : records.length === 2 ? 'respond' : 'evaluate';
      const role = intent === 'evaluate' ? 'reviewer' : 'executor';
      const result = resolveIntent(catalog, { relations, warnings: [] }, {
        task_id: 'test', role, intent, ...(intent === 'evaluate' ? { outcome: 'pass' } : {}),
        expected_version: relations.basis_version, catalog_version: guidance.catalog_version,
        fields: { summary: 'actual result', body: 'Actual verification evidence', ...(intent === 'evaluate' ? {} : { code_changed: true, commits: ['actual-commit'] }) },
      });
      const next = projectRecordRelations(catalog, relations, [{ ...result.input, version: relations.basis_version + 1 }]);
      expect(next.diagnostics).toEqual([]);
      expect(result.input.payload.ref_version).toBe(intent === 'respond' ? 2 : intent === 'evaluate' ? 1 : undefined);
    }
  });
});

describe('record response obligations', () => {
  it('traces fail_code through a structured revision and re-review without claiming resolution', () => {
    const cursor = replay([code, fail, r(3, 'executor', 'revision', { ref_version: 2 }), r(4, 'reviewer', 'review', { verdict: 'pass', ref_version: 3 })]);
    expect(cursor.obligations).toEqual([expect.objectContaining({ source_version: 2, recipient_role: 'executor', response_family: 'implementation', dependencies: [], response_version: 3, disposition: 'responded' })]);
    expect(cursor.deliveries.map(d => [d.version, d.review_versions])).toEqual([[1, [2]], [3, [4]]]);
    expect(cursor.obligations[0]!.explanation).toContain('是否解决仍待');
    expect(cursor.diagnostics).toEqual([]);
  });

  it('keeps full fail_design as two stages and design flow as one stage', () => {
    const records = [r(1, 'architect', 'design'), r(2, 'executor', 'code_changes'), r(3, 'reviewer', 'review', { verdict: 'fail_design', ref_version: 2 })];
    const first = replay(records, 'full');
    const [direct, followup] = first.obligations;
    expect(direct).toMatchObject({ source_version: 3, recipient_role: 'architect', response_family: 'proposal', dependencies: [], disposition: 'pending' });
    expect(followup).toMatchObject({ source_version: 3, recipient_role: 'executor', response_family: 'implementation', dependencies: [direct!.id], disposition: 'waiting_dependency' });
    const next = projectRecordRelations(compiled, first, [r(4, 'architect', 'design', { ref_version: 3 })]);
    expect(next.obligations.map(o => [o.recipient_role, o.response_version, o.disposition])).toEqual([['architect', 4, 'responded'], ['executor', undefined, 'pending']]);
    const done = projectRecordRelations(compiled, next, [r(5, 'executor', 'revision', { ref_version: 3 })]);
    expect(done.obligations[1]!.response_version).toBe(5);
    expect(done).toEqual(replay([...records, r(4, 'architect', 'design', { ref_version: 3 }), r(5, 'executor', 'revision', { ref_version: 3 })], 'full'));
    const plan = replay([r(1, 'architect', 'design'), r(2, 'reviewer', 'review', { verdict: 'fail_design', ref_version: 1 })], 'design');
    expect(plan.obligations).toHaveLength(1);
    expect(plan.obligations[0]!.recipient_role).toBe('architect');
  });

  it.each([['direct', 'executor', 'code_changes', 'revision'], ['solo', 'executor', 'code_changes', 'revision'], ['design', 'architect', 'design', 'design']])('routes human reject by actual %s rules', (flow, recipient, initial, response) => {
    const records = [r(1, recipient, initial)];
    if (flow !== 'solo') records.push(r(2, 'reviewer', 'review', { verdict: 'pass', ref_version: 1 }));
    const v = records.length + 1;
    records.push(r(v, 'human', 'decision', { decision: 'reject', body: 'Re-run the external evidence' }));
    const cursor = replay(records, flow);
    expect(cursor.obligations[0]).toMatchObject({ source_version: v, recipient_role: recipient, dependencies: [] });
    expect(cursor.sources[v]!.record.payload.body).toBe('Re-run the external evidence');
    expect(cursor.obligations[0]!.source_body).toBe('Re-run the external evidence');
    const next = projectRecordRelations(compiled, cursor, [r(v + 1, recipient, response, { ref_version: v })]);
    expect(next.obligations[0]!.response_version).toBe(v + 1);
  });

  it('honors actual withdrawal even if prose calls it ordinary progress, and refuses the withdrawn review target', () => {
    const cursor = replay([code, r(2, 'executor', 'note', { body: '普通进度' })]);
    expect(cursor.deliveries[0]!.withdrawn).toBe(true);
    expect(cursor.obligations[0]).toMatchObject({ source_version: 2, recipient_role: 'executor' });
    const next = projectRecordRelations(compiled, cursor, [r(3, 'reviewer', 'review', { verdict: 'pass', ref_version: 1 })]);
    expect(next.deliveries[0]!.review_versions).toEqual([]);
    expect(next.obligations[0]!.response_version).toBeUndefined();
    expect(next.diagnostics.some(d => d.code === 'UNKNOWN_RELATION')).toBe(true);
  });

  it('does not cancel returns via note, launch, ack, prose, newer pass, or wrong author', () => {
    const records = [code, fail, r(3, 'executor', 'note', { ref_version: 2, body: 'v2 已处理' }), r(4, 'human', 'note', { ack: true }),
      r(5, 'human', 'note', { launch: { role: 'executor' } }), r(6, 'architect', 'revision', { ref_version: 2 }), r(7, 'reviewer', 'review', { verdict: 'pass', ref_version: 1 })];
    const cursor = replay(records);
    expect(cursor.obligations[0]!.response_version).toBeUndefined();
    expect(cursor.obligations[0]!.disposition).toBe('pending');
  });

  it.each([undefined, 1, 3, 99, 2.5, '2'])('completes the unique return with missing/wrong/self/future reference %s', (ref) => {
    const record = r(3, 'executor', 'revision', ref === undefined ? {} : { ref_version: ref });
    const cursor = replay([code, fail, record]);
    expect(cursor.obligations[0]!.response_version).toBe(3);
    expect(cursor.diagnostics).toEqual([expect.objectContaining({ code: 'REFERENCE_COMPLETED', source_version: 3 })]);
    expect(cursor.sources[3]!.record).toEqual(record);
  });

  it('requires substantive mandatory fields and the right historical response row', () => {
    expect(replay([code, fail, r(3, 'executor', 'revision', { ref_version: 2, body: '' })]).obligations[0]!.response_version).toBeUndefined();
    const cursor = replay([code, fail, r(3, 'executor', 'code_changes'), r(4, 'executor', 'revision', { ref_version: 2 })]);
    expect(cursor.obligations[0]!.response_version).toBe(4);
    expect(cursor.diagnostics.some(d => d.source_version === 3 && d.code === 'UNKNOWN_RELATION')).toBe(true);
  });

  it('keeps multiple sources and recipient roles independent with response_refs', () => {
    const records = [code, fail, r(3, 'executor', 'revision', { ref_version: 2 }), r(4, 'reviewer', 'review', { verdict: 'fail_code', ref_version: 3 }),
      r(5, 'executor', 'revision', { ref_version: 4 }), r(6, 'reviewer', 'review', { verdict: 'pass', ref_version: 5 }), r(7, 'human', 'decision', { decision: 'reject' })];
    const provider: ReturnTargetProvider = { resolve(input) {
      const result = RuleReturnTargetProvider.resolve(input);
      return result.kind === 'resolved' ? { kind: 'resolved', targets: [...result.targets, ...result.targets.map(t => ({ ...t, recipient_role: 'architect', response_family: 'proposal' }))] } : result;
    } };
    const cursor = replay(records, 'direct', provider);
    const open = cursor.obligations.filter(o => o.response_version === undefined);
    expect(open.map(o => o.source_version)).toEqual([2, 4, 7, 7]);
    // Explicit multi-target response can only discharge compatible recipient obligations.
    const done = projectRecordRelations(compiled, cursor, [r(8, 'executor', 'revision', { ref_version: 7, response_refs: [2, 4] })], provider);
    expect(done.obligations.filter(o => o.recipient_role === 'architect').every(o => o.response_version === undefined)).toBe(true);
  });

  it('binds a missing review reference before creating the two-stage followup', () => {
    const cursor = replay([r(1, 'architect', 'design'), r(2, 'executor', 'code_changes'), r(3, 'reviewer', 'review', { verdict: 'fail_design' })], 'full');
    expect(cursor.obligations).toHaveLength(2);
    expect(cursor.obligations[0]!.recipient_role).toBe('architect');
    expect(cursor.obligations[1]).toMatchObject({ recipient_role: 'executor', disposition: 'waiting_dependency' });
    expect(cursor.deliveries[1]!.review_versions).toEqual([3]);
    expect(cursor.diagnostics.map(d => d.code)).toEqual(['REFERENCE_COMPLETED']);
  });

  it('retains unroutable negative outcomes for every role and ended leftovers', () => {
    const cursor = replay([code, r(2, 'reviewer', 'review', { verdict: 'fail_design', ref_version: 1 })]);
    expect(cursor.obligations).toEqual([]);
    expect(cursor.unresolved_returns[0]).toMatchObject({ source_version: 2, outcome: 'fail_design', disposition: 'unroutable', effect: { warning: 'OUT_OF_TABLE' } });
    const g = publicationGuidance(compiled, cursor);
    expect(Object.values(g.by_role).every(group => group.messages.some(m => m.includes('接收方未知')))).toBe(true);
    const ended = replay([code, fail, r(3, 'human', 'decision', { decision: 'close' })]);
    expect(ended.obligations[0]).toMatchObject({ disposition: 'ended' });
    expect(ended.obligations[0]!.response_version).toBeUndefined();
    const endedGuidance = publicationGuidance(compiled, ended);
    expect(Object.values(endedGuidance.by_role).flatMap(g => g.actions).every(a => !['initial', 'response', 'evaluation', 'withdrawal', 'reference'].includes(a.phase))).toBe(true);
    expect(endedGuidance.by_role.human!.actions.find(a => a.fields.decision === 'close')).toMatchObject({ effect: { next_status: 'closed' }, availability: 'needs_input' });
    const approved = replay([code, fail, r(3, 'executor', 'revision', { ref_version: 1, body: '' }), r(4, 'reviewer', 'review', { verdict: 'pass', ref_version: 1 }), r(5, 'human', 'decision', { decision: 'approve' })]);
    expect(approved.obligations[0]).toMatchObject({ disposition: 'ended' });
    expect(approved.obligations[0]!.response_version).toBeUndefined();
    expect(publicationGuidance(compiled, approved).by_role.executor!.pending_returns[0]!.disposition).toBe('ended');
    expect(replay([code, fail, r(3, 'unknown-author', 'decision', { decision: 'close' })]).obligations[0]!.disposition).toBe('ended');
  });

  it('diagnoses duplicate versions and preserves cold/batched replay identity', () => {
    const records = [code, fail, r(2, 'reviewer', 'review', { verdict: 'fail_code', ref_version: 1 }), r(3, 'executor', 'revision', { ref_version: 2 })];
    const cursor = replay(records);
    expect(cursor.obligations).toEqual([]);
    expect(cursor.diagnostics.map(d => d.code)).toContain('DUPLICATE_VERSION');
    expect(cursor.unresolved_returns).toHaveLength(2);
    for (let split = 0; split <= records.length; split++) expect(projectRecordRelations(compiled, replay(records.slice(0, split)), records.slice(split))).toEqual(cursor);
    const ordered = [code, fail, r(3, 'executor', 'revision', { ref_version: 2 }), r(4, 'reviewer', 'review', { verdict: 'pass', ref_version: 3 })];
    for (let split = 0; split <= ordered.length; split++) expect(projectRecordRelations(compiled, replay(ordered.slice(0, split)), ordered.slice(split))).toEqual(replay(ordered));
  });

  it('never overwrites an older source and discharges extra sources only with explicit response_refs', () => {
    const cursor = replay([code, fail, r(3, 'executor', 'revision', { body: '' }), r(4, 'reviewer', 'review', { verdict: 'fail_code', ref_version: 1 })]);
    expect(cursor.obligations.map(o => [o.source_version, o.response_version])).toEqual([[2, undefined], [4, undefined]]);
    const g = publicationGuidance(compiled, cursor);
    expect(g.by_role.executor!.actions.filter(a => a.phase === 'response').map(a => a.fields.ref_version)).toEqual([2, 4]);
    const next = projectRecordRelations(compiled, cursor, [r(5, 'executor', 'revision', { ref_version: 2, response_refs: [4] })]);
    expect(next.obligations.map(o => [o.source_version, o.response_version])).toEqual([[2, 5], [4, 5]]);
  });

  it('uses a replacement provider as the sole source of recipients and propagates unresolved reasons', () => {
    const injected: ReturnTargetProvider = { resolve: input => input.outcome?.effect === 'return' ? { kind: 'resolved', targets: [{ recipient_role: 'architect', response_family: 'proposal', evidence: { provider: 'injected', explanation: 'Explicit test source' } }] } : { kind: 'not_applicable' } };
    const cursor = replay([code, fail], 'direct', injected);
    expect(cursor.obligations[0]).toMatchObject({ recipient_role: 'architect', response_family: 'proposal', route_evidence: { provider: 'injected' } });
    expect(publicationGuidance(compiled, cursor).by_role.architect!.pending_returns).toHaveLength(1);
    expect(publicationGuidance(compiled, cursor).by_role.executor!.pending_returns).toEqual([]);
    for (const field_state of ['absent', 'invalid', 'conflict', 'multiple'] as const) {
      const missing: ReturnTargetProvider = { resolve: input => input.outcome?.effect === 'return' ? { kind: 'unresolved', reason: field_state, field_state } : { kind: 'not_applicable' } };
      expect(replay([code, fail], 'direct', missing).unresolved_returns[0]!.explanation).toContain(field_state);
      expect(replay([code, fail], 'direct', missing).unresolved_returns[0]!.target_state).toBe(field_state);
    }
    // Current production ignores any future record target field.
    expect(replay([code, { ...fail, payload: { ...fail.payload, return_to: 'architect' } }]).obligations[0]!.recipient_role).toBe('executor');
  });
});

describe('publication guidance and shared descriptions', () => {
  it('provides initial work, response references, separate review outcomes, and local route gaps', () => {
    const initial = work([]);
    expect(initial.by_role.executor!.actions.find(a => a.phase === 'initial')).toMatchObject({ content_type: 'code_changes', fields: {}, availability: 'needs_input' });
    const returns = work([code, fail]);
    expect(returns.by_role.executor!.actions.find(a => a.phase === 'response')).toMatchObject({ fields: { ref_version: 2 }, references: [{ version: 2 }], availability: 'needs_input' });
    const actions = work([code]).by_role.reviewer!.actions.filter(a => a.phase === 'evaluation');
    expect(actions).toHaveLength(4);
    expect(actions.every(a => a.fields.ref_version === 1)).toBe(true);
    expect(actions.find(a => a.fields.verdict === 'fail_design')).toMatchObject({ availability: 'blocked', effect: { warning: 'OUT_OF_TABLE' } });
    expect(actions.find(a => a.fields.verdict === 'pass')!.explanation).toContain('当前有效交付');
    expect(Object.keys(initial.field_definitions)).not.toContain('payload.exit_conditions');
    expect(Object.keys(work([code]).field_definitions)).toContain('payload.exit_conditions[].evidence');
    for (const g of [initial, returns, work([code])]) {
      expect(Object.values(g.by_role).every(group => group.messages.length || group.actions.length)).toBe(true);
      expect(Object.values(g.by_role).flatMap(group => group.actions).every(a => a.explanation && a.required_inputs.every(i => i.definition.meaning))).toBe(true);
    }
  });

  it('blocks ordinary work on existing diagnostics but describes exact unexhausted fixes', () => {
    const cursor = replay([code]);
    const warning = { version: 2, code: 'REVIEW_SCOPE_SECTION_MISSING' as const, supportedFixes: [{ field: 'payload.body', instruction: 'Add actual scope evidence', record: { role: 'reviewer', content_type: 'note', ref_version: 2 } }] };
    const g = publicationGuidance(compiled, cursor, [warning]);
    expect(g.by_role.reviewer!.actions.filter(a => a.phase === 'evaluation').every(a => a.availability === 'blocked')).toBe(true);
    expect(g.by_role.reviewer!.actions.find(a => a.phase === 'repair')).toMatchObject({ fields: { ref_version: 2 }, availability: 'needs_input' });
    const exhausted = publicationGuidance(compiled, cursor, [{ ...warning, correction: { root_version: 2, round: 2, limit: 2, exhausted: true } }]);
    expect(exhausted.by_role.reviewer!.actions.some(a => a.phase === 'repair')).toBe(false);
    for (const decision of ['approve', 'close']) {
      const ended = replay([code, r(2, 'reviewer', 'review', { verdict: 'pass', ref_version: 1 }), r(3, 'human', 'decision', { decision })]);
      expect(publicationGuidance(compiled, ended, [warning]).by_role.reviewer!.actions.some(a => a.phase === 'repair')).toBe(true);
      const exhaustedEnded = publicationGuidance(compiled, ended, [{ ...warning, correction: { root_version: 2, round: 2, limit: 2, exhausted: true } }]);
      expect(exhaustedEnded.by_role.reviewer!.actions.some(a => a.phase === 'repair')).toBe(false);
    }
  });

  it('uses supported fix reference constraints for responses and checks withdrawal prerequisites with the matcher', () => {
    const first = [r(1, 'architect', 'design'), r(2, 'executor', 'code_changes'), r(3, 'reviewer', 'review', { verdict: 'fail_design', ref_version: 2 }), r(4, 'architect', 'design', { ref_version: 3 }), r(5, 'executor', 'code_changes')];
    const cursor = replay(first, 'full');
    const warning = { version: 5, code: 'EXPECTED_REVISION' as const, supportedFixes: [{ field: 'payload.ref_version', instruction: 'Actual repair', record: { role: 'executor', content_type: 'revision', ref_version: 3 } }] };
    const g = publicationGuidance(compiled, cursor, [warning]);
    expect(g.by_role.executor!.actions.find(a => a.phase === 'withdrawal')).toMatchObject({ availability: 'needs_input', fields: { ref_version: 5 } });
    const next = projectRecordRelations(compiled, cursor, [r(6, 'executor', 'note', { ref_version: 5 })]);
    const actions = publicationGuidance(compiled, next, [warning]).by_role.executor!.actions.filter(a => a.phase === 'response');
    expect(actions.find(a => a.fields.ref_version === 3)!.availability).toBe('needs_input');
    expect(actions.find(a => a.fields.ref_version === 6)!.availability).toBe('blocked');
  });

  it('propagates changed descriptions to all description consumers without generating author evidence', () => {
    const catalog = structuredClone(compiled.catalog) as unknown as { fields: { meaning: string }[] } & RecordCatalog;
    catalog.fields[0]!.meaning = 'New summary meaning';
    const c = compileCatalog(compiled.machine, catalog);
    const g = publicationGuidance(c, initialRelations(c, 'direct'));
    const descriptions = describeProtocol(c);
    expect(descriptions.text).toContain('New summary meaning');
    expect(descriptions.fields['payload.summary']).toContain('New summary meaning');
    expect(g.field_definitions['payload.summary']!.meaning).toBe('New summary meaning');
    for (const action of Object.values(g.by_role).flatMap(group => group.actions)) {
      expect(action.fields).not.toHaveProperty('body');
      expect(action.fields).not.toHaveProperty('commits');
      expect(action.fields).not.toHaveProperty('exit_conditions');
    }
  });

  it('distinguishes old Hub, unknown schema, project, unavailable projection and known empty actions', () => {
    expect(renderGuidance(undefined).join('\n')).toContain('此 Hub 未提供本轮指引');
    const p = projectGuidance(compiled, 9);
    expect(p).toMatchObject({ scope: 'project', quality: 'not_applicable', basis_version: 9 });
    expect(renderGuidance(p).join('\n')).toContain('跨任务记忆流');
    expect(renderGuidance({ ...p, schema_version: 99 } as unknown as typeof p).join('\n')).toContain('未知版本');
    const empty = { ...p, scope: 'task' as const, quality: 'complete' as const, by_role: { 'novel-role': { actions: [], pending_returns: [], messages: ['No work now'] } } };
    expect(renderGuidance(empty).join('\n')).toContain('已知当前无动作');
    expect(renderGuidance({ ...empty, quality: 'unavailable' }).join('\n')).toContain('投影不可用');
  });

  it('supports a newly owned response family and renamed machine vocabulary without kernel branches', () => {
    const catalog = structuredClone(compiled.catalog);
    const machine = structuredClone(compiled.machine);
    const role = { ...catalog.roles[1]!, id: 'builder-new', waiting_for: 'agent:builder-new' };
    const data: RecordCatalog = { ...catalog, roles: [...catalog.roles.filter(r => r.id !== 'executor'), role], forms: catalog.forms.map(f => ({ ...f, authors: f.authors.map(r => r === 'executor' ? role.id : r) })) };
    const changed: CatalogMachine = { ...machine, waiting: Object.fromEntries(Object.entries(machine.waiting).map(([s, route]) => [s, route === 'agent:executor' ? role.waiting_for : route])), rules: machine.rules.map(r => ({ ...r, authors: authorsForBinding(data, r.id), when: { ...r.when, ...(r.when.role === 'executor' ? { role: role.id } : {}) } })) };
    const c = compileCatalog(changed, data);
    const renamed = [r(1, role.id, 'code_changes'), fail, r(3, role.id, 'revision', { ref_version: 2 })];
    const cursor = projectRecordRelations(c, initialRelations(c, 'direct'), renamed);
    expect(cursor.obligations[0]).toMatchObject({ recipient_role: role.id, response_version: 3 });
    expect(publicationGuidance(c, cursor).by_role[role.id]).toBeDefined();
  });

  it('replays the same two-stage obligation after every business identifier is renamed', () => {
    const { machine, catalog } = compiled;
    const names = new Set([...Object.keys(machine.initial), ...Object.keys(machine.waiting), ...Object.values(machine.waiting),
      ...catalog.roles.map(r => r.id), ...catalog.forms.flatMap(f => [f.id, f.family, f.intent]), ...catalog.envelopes.flatMap(e => [e.id, e.content_type]),
      ...catalog.body_templates, ...catalog.outcomes.flatMap(s => [s.id, ...s.outcomes.map(o => o.value)]), ...machine.rules.map(r => r.id)]);
    const mapping = new Map([...names].map((name, i) => [name, `symbol_${i}`]));
    const n = (s: string) => mapping.get(s) ?? s;
    const changed: CatalogMachine = { initial: Object.fromEntries(Object.entries(machine.initial).map(([f, s]) => [n(f), n(s)])),
      waiting: Object.fromEntries(Object.entries(machine.waiting).map(([s, route]) => [n(s), n(route)])), rules: machine.rules.map(r => ({ ...r, id: n(r.id), authors: r.authors.map(n),
        ...(r.to ? { to: n(r.to) } : {}), when: { ...r.when,
          ...(r.when.flow ? { flow: r.when.flow.map(n) } : {}), ...(r.when.status ? { status: r.when.status.map(n) } : {}),
          ...(r.when.role ? { role: n(r.when.role) } : {}), ...(r.when.content_type ? { content_type: n(r.when.content_type) } : {}),
          ...(r.when.verdict ? { verdict: r.when.verdict.map(n) } : {}), ...(r.when.decision ? { decision: r.when.decision.map(n) } : {}),
        } })) };
    const data: RecordCatalog = { ...catalog, roles: catalog.roles.map(r => ({ ...r, id: n(r.id), waiting_for: n(r.waiting_for) })),
      forms: catalog.forms.map(f => ({ ...f, id: n(f.id), authors: f.authors.map(n), family: n(f.family), intent: n(f.intent), envelope: n(f.envelope), body_template: n(f.body_template),
        ...(f.outcome_set ? { outcome_set: n(f.outcome_set) } : {}), ...(f.outcome_values ? { outcome_values: f.outcome_values.map(n) } : {}) })),
      envelopes: catalog.envelopes.map(e => ({ ...e, id: n(e.id), content_type: n(e.content_type) })), body_templates: catalog.body_templates.map(n),
      outcomes: catalog.outcomes.map(s => ({ ...s, id: n(s.id), outcomes: s.outcomes.map(o => ({ ...o, value: n(o.value), ...(o.response ? { response: { ...o.response, families: o.response.families.map(n) } } : {}) })) })),
      bindings: catalog.bindings.map(b => ({ ...b, rule_id: n(b.rule_id), forms: b.forms.map(n) })), dependencies: catalog.dependencies.map(d => ({ form: n(d.form), requires: n(d.requires) })) };
    const c = compileCatalog(changed, data);
    const records = [r(1, 'architect', 'design'), r(2, 'executor', 'code_changes'), r(3, 'reviewer', 'review', { verdict: 'fail_design', ref_version: 2 }), r(4, 'architect', 'design', { ref_version: 3 }), r(5, 'executor', 'revision', { ref_version: 3 })];
    const renamed = records.map(r => ({ ...r, role: n(r.role), content_type: n(r.content_type), payload: { ...r.payload, ...(typeof r.payload.verdict === 'string' ? { verdict: n(r.payload.verdict) } : {}) } }));
    const cursor = projectRecordRelations(c, initialRelations(c, n('full')), renamed);
    expect(cursor.obligations.map(o => [o.source_version, o.recipient_role, o.response_family, o.response_version])).toEqual([[3, n('architect'), n('proposal'), 4], [3, n('executor'), n('implementation'), 5]]);
    expect(cursor.status).toBe(n('reviewing'));
    expect(publicationGuidance(c, cursor).by_role[n('reviewer')]!.actions.filter(a => a.phase === 'evaluation')).toHaveLength(4);
  });

  it('keeps business names out of new computation and presentation kernels', async () => {
    const forbidden = new Set([...Object.keys(compiled.machine.initial), ...Object.keys(compiled.machine.waiting), ...compiled.catalog.roles.map(r => r.id), ...compiled.catalog.envelopes.map(e => e.content_type), ...compiled.machine.rules.map(r => r.id)]);
    forbidden.delete('decision'); // structural phase / envelope key
    for (const file of ['src/hub/record-relations.ts', 'src/hub/publication-guidance.ts', 'src/core/cli/render-guidance.ts']) {
      const source = await readFile(new URL(`../../../${file}`, import.meta.url), 'utf8');
      const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node) => { if (ts.isStringLiteralLike(node)) expect(forbidden.has(node.text), `${file}: ${node.text}`).toBe(false); ts.forEachChild(node, visit); };
      visit(ast);
    }
  });
});
