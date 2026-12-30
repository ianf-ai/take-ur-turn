import { describe, expect, it } from 'vitest';
import { compile, validateWorkflow } from '../../../src/hub/workflow-compiler.js';
import { snapshotCatalog, snapshotDigest } from '../../../src/hub/workflow-snapshot.js';
import { initialRelations, projectRecordRelations } from '../../../src/hub/record-relations.js';
import { publicationGuidance, projectGuidance } from '../../../src/hub/publication-guidance.js';
import { selectTurnView, projectPublicationGuidance, HIDDEN_REVIEW_SUMMARY } from '../../../src/hub/read-view.js';
import { derive } from '../../../src/hub/state-machine.js';
import { resolveIntent } from '../../../src/hub/publish-intent.js';
import { RECORD_CATALOG } from '../../../src/hub/intent-catalog-data.js';
import { custom, record, scenario } from './workflow-fixtures.js';
import type { ContextRecord } from '../../../src/protocol/types.js';
import type { WorkflowDeclaration, WorkflowSnapshot, ReviewNode } from '../../../src/protocol/workflow.js';

function frozen(declaration: WorkflowDeclaration, flow: string): WorkflowSnapshot {
  const normalized = validateWorkflow(declaration).declaration;
  const compiled = compile(normalized);
  const data = {
    ...compiled, catalog: { ...compiled.catalog, intent_parameters: RECORD_CATALOG.intent_parameters! },
    workflow_protocol_version: 1 as const, id: normalized.id, flow,
    declaration: normalized, roles: normalized.roles.map(r => ({ ...r, skill_body: 'fixture skill', skill_source: r.skill })),
    source: 'test-only declaration',
  };
  return { ...data, digest: snapshotDigest(data) };
}
function world(records: ContextRecord[], declaration = custom('same-role'), flow = 'custom') {
  const workflow = frozen(declaration, flow), compiled = snapshotCatalog(workflow);
  const relations = projectRecordRelations(compiled, initialRelations(compiled, flow), records);
  const guidance = publicationGuidance(compiled, relations);
  const snapshot = {
    task_id: 'test', title: 'scope selection', description: 'Entire requirement\nwith the original closing conditions.',
    flow, status: relations.status, versions: records, workflow_snapshot: workflow,
  };
  const input = { scope: 'task' as const, snapshot, relations, publication_guidance: guidance };
  return { ...input, compiled, view: (position = relations.status) => selectTurnView({ ...input, position }) };
}
const ids = (result: ReturnType<typeof selectTurnView>) => result.versions.map(r => r.version);
const prefix = () => [record(1, 'architect', 'design'), record(2, 'executor', 'code_changes')];
const review = (v: number, ref: number, verdict = 'pass', role = 'reviewer') => record(v, role, 'review', {
  ref_version: ref, verdict, summary: `private summary ${v}`, body: `private rationale ${v}`,
  exit_conditions: [{ id: 1, verdict: '满足', evidence: `private evidence ${v}` }], extension: `private extension ${v}`,
});
function deepFreeze(value: unknown): void {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
  Object.freeze(value); Object.values(value).forEach(deepFreeze);
}
function verifyMaterials(w: ReturnType<typeof world>, expected: number[], position = w.relations.status) {
  const input = { scope: w.scope, snapshot: w.snapshot, relations: w.relations, publication_guidance: w.publication_guidance, position };
  const before = structuredClone(input); deepFreeze(input);
  const v = selectTurnView(input);
  expect(ids(v)).toEqual(expected); expect(v.quality).toBe('complete'); expect(v.needs_context).toEqual([]);
  expect(input).toEqual(before);
  expect(v.status).toBe(derive('test', w.snapshot.versions, w.snapshot.flow, w.snapshot.workflow_snapshot)!.status);
  expect(publicationGuidance(w.compiled, w.relations)).toEqual(w.publication_guidance);
  expect(v.versions).toEqual(w.snapshot.versions.filter(r => expected.includes(r.version)));
  return v;
}

describe('turn-view position selection', () => {
  it('isolates same-role positions, late repairs and copies in every guidance branch', () => {
    const records = [...prefix(), review(3, 2), review(4, 2, 'fail_code'),
      record(5, 'reviewer', 'note', { ref_version: 4, body: 'second repair' }),
      record(6, 'executor', 'revision', { ref_version: 4 }), review(7, 6),
      record(8, 'reviewer', 'note', { ref_version: 3, summary: 'private late summary', body: 'private late body' })];
    const w = world(records), g = w.publication_guidance;
    // Exercise all source-copy carriers, regardless of current canonical wording.
    const debt = w.relations.obligations[0]!;
    g.by_role.reviewer!.pending_returns.push({ ...debt, source_version: 3, source_summary: 'copied secret', source_body: 'copied secret', explanation: 'copied secret', route_evidence: { provider: 'test', explanation: 'copied secret' } });
    g.by_role.reviewer!.messages.push('copied secret');
    g.unresolved_returns.push({ source_version: 3, source_kind: 'review', source_summary: 'copied secret', source_body: 'copied secret', outcome: 'copied secret', disposition: 'unroutable', effect: { next_status: 'second', warning: null, retain_warnings: 'all', review_gate: false }, explanation: 'copied secret' });
    g.diagnostics.push({ code: 'SOURCE', source_version: 3, explanation: 'copied secret' });
    for (const group of Object.values(g.by_role)) for (const action of group.actions) {
      action.explanation = 'copied secret'; action.references.push({ version: 3, reason: 'copied secret' });
    }
    const before = structuredClone(w.publication_guidance);
    const v = w.view();
    expect(ids(v)).toContain(4); expect(ids(v)).toContain(5);
    for (const n of [3, 7, 8]) expect(ids(v)).not.toContain(n);
    const text = JSON.stringify(v);
    for (const secret of ['private summary 3', 'private rationale 3', 'private evidence 3', 'private extension 3', 'private late summary', 'private late body', 'copied secret']) expect(text).not.toContain(secret);
    expect(v.record_index.find(r => r.version === 8)).toMatchObject({ position: 'first', summary: HIDDEN_REVIEW_SUMMARY });
    expect(v.publication_guidance_view.by_role.reviewer!.pending_returns.at(-1)).toMatchObject({ content_ref: { version: 3, visibility: 'index' } });
    expect(w.publication_guidance).toEqual(before);
  });

  it('opens only the actual current chain and keeps delivery as the primary subject', () => {
    const d = custom('same-role'); (d.flows[0]!.nodes.second as ReviewNode).read_reviews = ['first'];
    const records = [...prefix(), review(3, 2, 'fail_code'), record(4, 'executor', 'revision', { ref_version: 3 }),
      review(5, 4), record(6, 'reviewer', 'note', { ref_version: 5 }), record(7, 'reviewer', 'note', { ref_version: 3 })];
    const w = world(records, d), v = w.view();
    expect(ids(v)).toEqual([1, 2, 4, 5, 6]);
    expect(v.publication_guidance_view.by_role.reviewer!.actions.filter(a => a.intent === 'evaluate').every(a => a.fields.ref_version === 4)).toBe(true);
    expect(v.record_index.find(r => r.version === 3)!.summary).toBe(HIDDEN_REVIEW_SUMMARY);
  });

  it('previous_review targets the direct predecessor without recursively opening earlier positions', () => {
    const d = custom('same-role'), f = d.flows[0]!, second = f.nodes.second as ReviewNode;
    second.read_reviews = ['first']; second.review_of = 'previous_review'; second.outcomes.pass = 'third'; second.outcomes.blocked_external = 'third';
    f.nodes.third = { ...structuredClone(second), after: ['second'], read_reviews: ['second'], outcomes: { ...second.outcomes, pass: 'pending_approval', blocked_external: 'pending_approval' } };
    const w = world([...prefix(), review(3, 2), review(4, 3)], d), v = w.view();
    expect(ids(v)).toEqual([1, 2, 4]);
    expect(v.publication_guidance_view.by_role.reviewer!.actions.filter(a => a.intent === 'evaluate').every(a => a.fields.ref_version === 4)).toBe(true);
    expect(JSON.stringify(v)).not.toContain('private rationale 3');
  });

  it('an allowed but untraversed review position contributes no historical records', () => {
    const d = custom('same-role'), f = d.flows[0]!, second = f.nodes.second as ReviewNode;
    f.nodes.alternate = { ...structuredClone(f.nodes.first as ReviewNode), after: ['revising'] };
    (f.nodes.first as ReviewNode).after = ['implementing'];
    (f.nodes.revising as { next: string }).next = 'alternate';
    second.after = ['first', 'alternate']; second.read_reviews = ['first'];
    const w = world([...prefix(), review(3, 2, 'fail_code'), record(4, 'executor', 'revision', { ref_version: 3 }), review(5, 4)], d);
    expect(w.relations.status).toBe('second');
    expect(ids(w.view())).toEqual([1, 2, 4]);
  });

  it('keeps task human originals, even if they quote another review, and the full description', () => {
    const human = record(4, 'human', 'note', { body: 'Human quotes private rationale 3', launch: { role: 'reviewer' } });
    const w = world([...prefix(), review(3, 2), human]);
    const v = w.view();
    expect(v.versions.find(r => r.version === 4)).toEqual(human);
    expect(v.description).toBe(w.snapshot.description);
    expect(v.versions.find(r => r.version === 3)).toBeUndefined();
  });

  it('does not open a review via after, a bare note or a note referencing the delivery', () => {
    const w = world([...prefix(), review(3, 2), record(4, 'reviewer', 'note', { ref_version: 2, body: 'leaking review' }), record(5, 'reviewer', 'note', { body: 'unassigned review' })]);
    const v = w.view(); expect(ids(v)).toEqual([1, 2]);
    expect(JSON.stringify(v)).not.toContain('leaking review');
    expect(v.record_index.filter(r => r.version >= 3).every(r => r.summary === HIDDEN_REVIEW_SUMMARY)).toBe(true);
  });

  it.each(['wrong-author', 'wrong-ref', 'duplicate'] as const)('keeps review material neutral while completing unique references (%s)', kind => {
    const records = [...prefix(), review(3, kind === 'wrong-ref' ? 1 : 2, 'pass', kind === 'wrong-author' ? 'outsider' : 'reviewer')];
    if (kind === 'duplicate') records.push(review(3, 2));
    const w = world(records), v = w.view('second');
    expect(v.quality).toBe(kind === 'wrong-ref' ? 'complete' : 'partial'); expect(ids(v)).not.toContain(3);
    if (kind === 'wrong-ref') {
      expect(w.relations.reviews).toEqual([expect.objectContaining({ version: 3, subject: 2 })]);
      expect(v.needs_context).toEqual([]);
      expect(v.publication_guidance_view.diagnostics).toEqual([expect.objectContaining({ code: 'REFERENCE_COMPLETED', source_version: 3 })]);
      const actions = v.publication_guidance_view.by_role.reviewer!.actions.filter(a => a.intent === 'evaluate');
      expect(actions).toHaveLength(4);
      expect(actions.every(a => a.fields.ref_version === 2 && a.references[0]!.version === 2)).toBe(true);
    }
    expect(v.record_index).toHaveLength(records.length);
    expect(v.record_index.filter(r => r.version === 3).every(r => r.summary === HIDDEN_REVIEW_SUMMARY)).toBe(true);
  });
});

describe('work materials and snapshot invariants', () => {
  it.each([false, true])('routes follow-up debt after a rejected revision (prerequisite responded=%s)', responded => {
    const records = [...prefix(), review(3, 2, 'fail_code'), record(4, 'executor', 'revision', { ref_version: 3 }), review(5, 4, 'fail_design')];
    if (responded) records.push(record(6, 'architect', 'design', { ref_version: 5 }));
    const w = world(records, scenario(), 'full');
    expect(w.relations.obligations.find(o => o.source_version === 5 && o.recipient_role === 'executor')!.disposition)
      .toBe(responded ? 'pending' : 'waiting_dependency');
    const expected = responded ? [1, 2, 4, 5, 6] : [1, 2, 4, 5];
    verifyMaterials(w, expected, 'implementing');
    const supplement = record(records.length + 1, 'reviewer', 'note', { ref_version: 5, body: 'Original closing conditions', extension: { exact: ['evidence'] } });
    verifyMaterials(world([...records, supplement], scenario(), 'full'), [...expected, supplement.version], 'implementing');
    expect(ids(w.view('revising'))).not.toContain(5);
  });

  for (const throughReview of [false, true]) {
    function forwardScenario() {
      const d = scenario(), f = d.flows[0]!;
      if (throughReview) {
        const first = f.nodes.reviewing as ReviewNode;
        first.outcomes.pass = 'followup'; first.outcomes.blocked_external = 'followup';
        f.nodes.final = { ...structuredClone(first), after: ['followup'], outcomes: { ...first.outcomes, pass: 'pending_approval', blocked_external: 'pending_approval' } };
      } else {
        (f.nodes.implementing as { next: string }).next = 'followup';
        (f.nodes.reviewing as ReviewNode).after = ['followup', 'revising'];
      }
      f.nodes.followup = { kind: 'work', role: 'executor', deliver: ['code_changes', 'revision'], next: throughReview ? 'final' : 'reviewing' };
      return d;
    }
    it(`retains forward revision ancestors (through review=${throughReview})`, () => {
      const records = prefix(); if (throughReview) records.push(review(3, 2));
      const head = record(records.length + 1, 'executor', 'revision'); records.push(head);
      const v = verifyMaterials(world(records, forwardScenario(), 'full'), [1, 2, head.version]);
      if (throughReview) {
        expect(v.record_index.find(r => r.version === 3)!.content_ref.visibility).toBe('index');
        expect(JSON.stringify(v)).not.toContain('private rationale 3');
      }
    });
    it(`starts a new cumulative root at forward code_changes (through review=${throughReview})`, () => {
      const records = prefix(); if (throughReview) records.push(review(3, 2));
      const head = record(records.length + 1, 'executor', 'code_changes'); records.push(head);
      verifyMaterials(world(records, forwardScenario(), 'full'), [1, head.version]);
    });
  }

  it('keeps a proven work supplement when its author also owns review, while unassigned review notes stay indexed', () => {
    const d = scenario(); (d.flows[0]!.nodes.reviewing as ReviewNode).role = 'architect';
    const supplement = record(2, 'architect', 'note', { ref_version: 1, body: 'Necessary proposal clarification', extension: { exact: ['source bytes'] } });
    const records = [record(1, 'architect', 'design'), supplement, record(3, 'executor', 'code_changes'),
      record(4, 'architect', 'note', { ref_version: 3, summary: 'Unassigned review summary', body: 'Unassigned review rationale' })];
    const v = verifyMaterials(world(records, d, 'full'), [1, 2, 3]);
    expect(v.record_index.find(r => r.version === 2)).toMatchObject({ position: 'designing', content_ref: { visibility: 'full' } });
    expect(v.versions.find(r => r.version === 2)).toEqual(supplement);
    expect(v.record_index.find(r => r.version === 4)!.summary).toBe(HIDDEN_REVIEW_SUMMARY);
    expect(JSON.stringify(v)).not.toContain('Unassigned review rationale');
  });

  it.each([undefined, 2, 3])('keeps the rejected work baseline when human ref=%s', ref => {
    const records = [...prefix(), review(3, 2), record(4, 'human', 'decision', { decision: 'reject', ...(ref ? { ref_version: ref } : {}) })];
    const w = world(records, scenario(), 'full'), v = verifyMaterials(w, [1, 2, 4]);
    expect(v.publication_guidance_view.by_role.executor!.actions.find(a => a.intent === 'respond')!.fields.ref_version).toBe(4);
    expect(v.record_index.find(r => r.version === 3)!.content_ref.visibility).toBe('index');
    expect(JSON.stringify(v)).not.toContain('private rationale 3');
  });

  it('retains the implementation root, revisions, proposal, original return and direct repairs', () => {
    const records = [...prefix(), review(3, 2, 'fail_code'), record(4, 'executor', 'revision', { ref_version: 3 }),
      review(5, 4, 'fail_code'), record(6, 'reviewer', 'note', { ref_version: 5, body: 'Original closing evidence' })];
    const w = world(records), v = w.view();
    expect(w.relations.status).toBe('revising'); expect(ids(v)).toEqual([1, 2, 4, 5, 6]);
    expect(v.versions.find(r => r.version === 5)).toEqual(records[4]);
    expect(v.record_index.find(r => r.version === 2)!.relations).toContainEqual({ kind: 'replaced_by', version: 4 });
    expect(v.record_index.find(r => r.version === 5)!.relations).not.toContainEqual(expect.objectContaining({ kind: 'responded_by' }));
  });

  it('keeps fail_design dependencies and new proposal together with the rejected implementation', () => {
    const records = [...prefix(), review(3, 2, 'fail_design'), record(4, 'architect', 'design', { ref_version: 3 })];
    const w = world(records), v = w.view();
    expect(w.relations.status).toBe('implementing'); expect(ids(v)).toEqual([1, 2, 3, 4]);
    expect(w.relations.obligations.map(o => o.disposition)).toEqual(['responded', 'pending']);
  });

  it('human reject without ref still supplies the returned family baseline', () => {
    const w = world([...prefix(), review(3, 2), review(4, 2), record(5, 'human', 'decision', { decision: 'reject', body: 'Run the exact external case again' })]);
    expect(w.relations.status).toBe('revising'); expect(ids(w.view())).toEqual([1, 2, 5]);
  });

  it('does not let reference design replace normal implementation, including before its first delivery', () => {
    const d = scenario();
    const records = [record(1, 'architect', 'design'), record(2, 'executor', 'code_changes'), record(3, 'architect', 'design')];
    const w = world(records, d, 'direct'), v = w.view();
    expect(ids(v)).toEqual([1, 2, 3]);
    expect(v.record_index.find(r => r.version === 3)!.relations).toContainEqual({ kind: 'reference' });
    expect(v.record_index.find(r => r.version === 2)!.relations).toContainEqual({ kind: 'current_delivery' });
    expect(ids(world([records[0]!], d, 'direct').view())).toEqual([1]);
  });

  it('uses the runtime forward-delivery form without restoring frozen response semantics', () => {
    const d = custom('same-role'), f = d.flows[0]!;
    (f.nodes.implementing as { deliver: string[] }).deliver = ['revision'];
    const w = world([record(1, 'architect', 'design')], d);
    const action = w.publication_guidance.by_role.executor!.actions.find(a => a.intent === 'deliver')!;
    expect(action.phase).toBe('initial');
    expect(w.snapshot.workflow_snapshot.catalog.forms.find(f => f.id === action.form_id)!.phase).toBe('response');
    expect(ids(w.view())).toEqual([1]);
    expect(w.view().publication_guidance_view.by_role.executor!.actions.find(a => a.id === action.id)).toMatchObject({ phase: 'initial', intent: 'deliver', fields: action.fields });
    const delivered = world([record(1, 'architect', 'design'), record(2, 'executor', 'revision')], d);
    expect(delivered.view().quality).toBe('complete');
    expect(ids(delivered.view())).toEqual([1, 2]);
  });

  it('keeps the original withdrawal and cumulative baseline without pretending the withdrawn head is current', () => {
    const w = world([...prefix(), record(3, 'executor', 'note', { body: 'Self-reported implementation issue and closing condition' })]);
    const v = w.view();
    expect(ids(v)).toEqual([1, 2, 3]);
    expect(v.record_index.find(r => r.version === 2)!.relations).toContainEqual({ kind: 'withdrawn', source_version: 3 });
    expect(v.record_index.find(r => r.version === 2)!.relations).not.toContainEqual({ kind: 'current_delivery' });
  });

  it('does not give another work position the same-role return, and retains waiting dependencies', () => {
    const records = [...prefix(), review(3, 2, 'fail_code')];
    expect(ids(world(records).view('implementing'))).not.toContain(3);
    const waiting = world([...prefix(), review(3, 2, 'fail_design')]);
    expect(waiting.relations.obligations[1]!.disposition).toBe('waiting_dependency');
    expect(ids(waiting.view('implementing'))).toEqual([1, 2, 3]);
  });

  it('a forward work entry after assessment keeps the work baseline without opening those assessments', () => {
    const d = custom('same-role'), f = d.flows[0]!, second = f.nodes.second as ReviewNode;
    second.outcomes.pass = 'followup'; second.outcomes.blocked_external = 'followup';
    f.nodes.followup = { kind: 'work', role: 'executor', deliver: ['revision'], next: 'pending_approval' };
    const w = world([...prefix(), review(3, 2), review(4, 2)], d);
    expect(w.relations.work_entry).toMatchObject({ kind: 'forward', source_version: 4 });
    expect(ids(w.view())).toEqual([1, 2]);
  });

  it('reports a missing necessary delivery without opening unresolved review contents', () => {
    const w = world([...prefix(), review(3, 2)]);
    w.relations.deliveries = w.relations.deliveries.filter(d => d.version !== 2);
    const v = w.view();
    expect(v.quality).toBe('partial'); expect(v.needs_context).toContainEqual({ code: 'MISSING_REVIEW_CHAIN', versions: [] });
    expect(ids(v)).not.toContain(3);
  });

  it('does not change intent construction, canonical guidance or derived status', () => {
    const w = world([...prefix(), review(3, 2, 'fail_code')]);
    const request = {
      task_id: 'test', role: 'executor', intent: 'explain', expected_version: 3,
      catalog_version: w.compiled.catalog_version,
      fields: { summary: 'Actual supplement', body: 'This is verified supplemental context.' },
    };
    const intent = resolveIntent(w.compiled, { relations: w.relations, warnings: [] }, request);
    const canonical = structuredClone(w.publication_guidance);
    w.view();
    expect(resolveIntent(w.compiled, { relations: w.relations, warnings: [] }, request)).toEqual(intent);
    expect(publicationGuidance(w.compiled, w.relations)).toEqual(canonical);
  });

  it('keeps mismatched requested/current positions explicit without changing action semantics', () => {
    const w = world([...prefix(), review(3, 2)]), v = w.view('first');
    expect(v.read_view).toMatchObject({ requested_position: 'first', current_position: 'second', is_current_position: false });
    expect(v.publication_guidance_view.by_role.reviewer!.actions.map(a => a.id)).toEqual(w.publication_guidance.by_role.reviewer!.actions.map(a => a.id));
  });

  it('does not mutate any input and returns exact original records with all extensions', () => {
    const records = [...prefix(), review(3, 2)]; records[1]!.payload.extension = { deeply: ['preserved'] };
    const w = world(records), input = { scope: w.scope, snapshot: w.snapshot, relations: w.relations, publication_guidance: w.publication_guidance, position: w.relations.status };
    const before = structuredClone(input); deepFreeze(input);
    const v = selectTurnView(input); expect(input).toEqual(before);
    expect(v.status).toBe(derive('test', records, 'custom', w.snapshot.workflow_snapshot)!.status);
    expect(v.versions).toEqual(records.filter(r => ids(v).includes(r.version)));
    expect(v.record_index.map(r => r.version)).toEqual(records.map(r => r.version));
    for (const [role, group] of Object.entries(w.publication_guidance.by_role)) {
      const visible = v.publication_guidance_view.by_role[role]!;
      expect(visible.actions.map(({ explanation, references, ...rest }) => rest)).toEqual(group.actions.map(({ explanation, references, ...rest }) => rest));
      expect(visible.actions.map(a => a.references.map(r => r.version))).toEqual(group.actions.map(a => a.references.map(r => r.version)));
    }
  });

  it('is identical after every hot/cold relation replay boundary', () => {
    const records = [...prefix(), review(3, 2, 'fail_code'), record(4, 'executor', 'revision', { ref_version: 3 }), review(5, 4)];
    const w = world(records), expected = w.view();
    for (let i = 0; i <= records.length; i++) {
      const partial = projectRecordRelations(w.compiled, initialRelations(w.compiled, 'custom'), records.slice(0, i));
      const relations = projectRecordRelations(w.compiled, partial, records.slice(i));
      expect(selectTurnView({ ...w, relations, position: relations.status, publication_guidance: publicationGuidance(w.compiled, relations) })).toEqual(expected);
    }
  });

  it('refuses mixed bases, scopes, flows, non-worker and unknown positions', () => {
    const w = world(prefix());
    expect(() => w.view('missing')).toThrow('unknown frozen position');
    expect(() => w.view('pending_approval')).toThrow('work or review');
    expect(() => selectTurnView({ ...w, position: 'first', publication_guidance: { ...w.publication_guidance, basis_version: 1 } })).toThrow('complete guidance snapshot');
    expect(() => selectTurnView({ ...w, position: 'first', relations: { ...w.relations, flow: 'another' } })).toThrow('matching frozen');
  });
});

describe('project scope and duplicate audit material', () => {
  it('indexes all roles and audit records with zero bodies, before task human selection', () => {
    const w = world([]);
    const records = Array.from({ length: 54 }, (_, i) => record(i + 1, i < 46 ? 'human' : 'executor', 'note', { summary: `line ${i}\nsummary`, body: `project body ${i}`, launch: { role: 'executor' } }));
    const snapshot = { task_id: 'project', title: 'project', versions: records };
    const v = selectTurnView({ scope: 'project', snapshot, publication_guidance: projectGuidance(w.compiled, 54) });
    expect(ids(v)).toEqual([]); expect(v.record_index).toHaveLength(54);
    expect(v.record_index.every(r => !r.summary.includes('\n') && r.content_ref.visibility === 'index')).toBe(true);
    expect(v).not.toHaveProperty('status'); expect(v).not.toHaveProperty('workflow_snapshot');
    expect(JSON.stringify(v)).not.toContain('project body');
    expect(ids(world(records).view('first'))).toEqual(records.slice(0, 46).map(r => r.version));
  });

  it('handles empty project and neutralizes review/note summaries', () => {
    const w = world([]), run = (records: ContextRecord[]) => selectTurnView({ scope: 'project', snapshot: { task_id: 'project', title: 'project', versions: records }, publication_guidance: projectGuidance(w.compiled, records.length) });
    expect(run([])).toMatchObject({ versions: [], record_index: [], quality: 'not_applicable' });
    const v = run([review(1, 0), record(2, 'reviewer', 'note', { ref_version: 1, summary: 'private note' })]);
    expect(v.record_index.every(r => r.summary === HIDDEN_REVIEW_SUMMARY)).toBe(true);
  });

  it('retains duplicate rows, marks ambiguity and never opens a duplicate review via a human alias', () => {
    const records = [...prefix(), record(3, 'human', 'note', { body: 'original human audit' }), review(3, 2)];
    const v = world(records).view('first');
    expect(v.record_index).toHaveLength(4); expect(v.quality).toBe('partial');
    expect(v.record_index.filter(r => r.version === 3).every(r => r.ambiguous)).toBe(true);
    expect(v.versions.filter(r => r.version === 3)).toEqual([records[2]]);
  });

  it('projects full and indexed source references without changing canonical guidance', () => {
    const w = world([...prefix(), review(3, 2, 'fail_code')]);
    const canonical = structuredClone(w.publication_guidance);
    const v = projectPublicationGuidance(w.publication_guidance, new Set([3]));
    expect(v.by_role.executor!.pending_returns[0]).toMatchObject({ content_ref: { version: 3, visibility: 'full' } });
    expect(v.by_role.executor!.pending_returns[0]).not.toHaveProperty('source_body');
    expect(w.publication_guidance).toEqual(canonical);
  });
});
