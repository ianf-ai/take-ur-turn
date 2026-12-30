import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
import { COMPILED_CATALOG as compiled } from '../../../src/hub/catalog-protocol.js';
import { resolveIntent } from '../../../src/hub/publish-intent.js';
import { initialRelations, projectRecordRelations, type RelationRecord, type RelationsCursor, type ReturnTargetProvider } from '../../../src/hub/record-relations.js';
import { publicationGuidance } from '../../../src/hub/publication-guidance.js';
import { compileCatalog } from '../../../src/hub/record-catalog.js';
import { IntentError, type PublishIntentInput } from '../../../src/protocol/publish-intent.js';
import type { CatalogMachine, RecordCatalog } from '../../../src/protocol/record-catalog.js';
const fields = { summary: 'Verified result', body: 'Executed the required checks; no code changes.', code_changed: false, no_code_reason: 'no code changes.' };
const r = (version: number, role: string, content_type: string, payload: Record<string, unknown> = {}): RelationRecord => ({ version, role, content_type, payload: { summary: 'Actual result', body: 'Actual verification evidence', ...payload } });
const code = r(1, 'executor', 'code_changes');
const fail = r(2, 'reviewer', 'review', { verdict: 'fail_code', ref_version: 1 });
const replay = (records: RelationRecord[], flow = 'direct', provider?: ReturnTargetProvider) => projectRecordRelations(compiled, initialRelations(compiled, flow), records, provider);
const req = (cursor: RelationsCursor, extra: Partial<PublishIntentInput> = {}): PublishIntentInput => ({ task_id: 'test', role: 'executor', intent: 'deliver', fields, expected_version: cursor.basis_version, catalog_version: compiled.catalog_version, ...extra });
const solve = (cursor: RelationsCursor, extra: Partial<PublishIntentInput> = {}) => resolveIntent(compiled, { relations: cursor, warnings: [] }, req(cursor, extra));
function failure(fn: () => unknown, code: string, field?: string) {
  try { fn(); throw new Error('expected failure'); } catch (e) { expect(e).toBeInstanceOf(IntentError); expect(e).toMatchObject({ code, details: { ...(field ? { field } : {}), observed_version: expect.any(Number), catalog_version: compiled.catalog_version, candidates: expect.any(Array) } }); }
}

describe('pure catalog intent construction', () => {
  it('constructs first delivery, response, assessment, explanation, withdrawal and human choices', () => {
    expect(solve(replay([])).input).toMatchObject({ role: 'executor', content_type: 'code_changes', payload: { summary: fields.summary, body: fields.body } });
    expect(solve(replay([])).input.payload).not.toHaveProperty('code_changed');
    expect(solve(replay([code, fail]), { intent: 'respond' }).input).toMatchObject({ content_type: 'revision', payload: { ref_version: 2 } });
    const cursor = replay([code]);
    expect(solve(cursor, { role: 'reviewer', intent: 'evaluate', outcome: 'pass', fields: { summary: 'Checked', body: 'Real assessment' } }).input).toMatchObject({ content_type: 'review', payload: { verdict: 'pass', ref_version: 1 } });
    expect(solve(cursor, { intent: 'withdraw', fields: { summary: 'Withdraw', body: 'Issue and closure requirements' } }).input).toMatchObject({ content_type: 'note', payload: { ack: false, ref_version: 1 } });
    failure(() => solve(cursor, { intent: 'explain', fields: { summary: 'Update', body: 'Progress' } }), 'NOT_APPLICABLE');
    expect(solve(cursor, { role: 'architect', intent: 'explain', fields: { summary: 'Update', body: 'Progress' } }).input.content_type).toBe('note');
    const gate = replay([code, r(2, 'reviewer', 'review', { verdict: 'pass', ref_version: 1 })]);
    for (const outcome of ['approve', 'reject']) expect(solve(gate, { role: 'human', intent: 'decide', outcome, fields: { summary: 'Decision', body: 'Human rationale' } }).input.payload.decision).toBe(outcome);
    expect(solve(cursor, { role: 'human', intent: 'acknowledge', fields: { summary: 'Ack', body: 'Human checked warnings' } }).input.payload.ack).toBe(true);
    expect(solve(cursor, { role: 'human', intent: 'close', outcome: 'close', fields: { summary: 'Close', body: 'Human authorized closure' } }).input.payload.decision).toBe('close');
  });

  it('keeps two-stage fail_design references and injected target providers', () => {
    const records = [r(1, 'architect', 'design'), r(2, 'executor', 'code_changes'), r(3, 'reviewer', 'review', { verdict: 'fail_design', ref_version: 2 })];
    const cursor = replay(records, 'full');
    failure(() => solve(cursor, { intent: 'respond' }), 'NOT_APPLICABLE');
    expect(solve(cursor, { role: 'architect', intent: 'respond', fields: { summary: 'New plan', body: 'Actual response' } }).input).toMatchObject({ content_type: 'design', payload: { ref_version: 3 } });
    const next = replay([...records, r(4, 'architect', 'design', { ref_version: 3 })], 'full');
    expect(solve(next, { intent: 'respond' }).input).toMatchObject({ content_type: 'revision', payload: { ref_version: 3 } });
    const provider: ReturnTargetProvider = { resolve: input => input.outcome?.effect === 'return' ? { kind: 'resolved', targets: [{ recipient_role: 'executor', response_family: 'implementation', evidence: { provider: 'injected', explanation: 'Alternate source' } }] } : { kind: 'not_applicable' } };
    const injected = replay([code, fail], 'direct', provider);
    expect(solve(injected, { intent: 'respond', targets: [injected.obligations[0]!.id] }).input.payload.ref_version).toBe(2);
  });

  it('requires evidence, explicit outcome, known fields and fresh observation', () => {
    const cursor = replay([]);
    failure(() => solve(cursor, { fields: { summary: 's' } }), 'MISSING_INPUTS');
    failure(() => solve(cursor, { fields: { ...fields, code_changed: true } }), 'MISSING_INPUTS');
    expect(solve(cursor, { fields: { summary: 'Actual', body: 'Actual code evidence', code_changed: true, commits: ['abc123'] } }).input.payload.commits).toEqual(['abc123']);
    failure(() => solve(cursor, { fields: { ...fields, commits: ['abc123'] } }), 'INPUT_CONFLICT');
    failure(() => solve(cursor, { fields: { ...fields, no_code_reason: 'Not present' } }), 'INPUT_CONFLICT');
    failure(() => solve(cursor, { fields: { ...fields, body: '待填写' } }), 'MISSING_INPUTS');
    for (const key of ['ref_version', 'response_refs', 'ack', 'decision', 'verdict', 'content_type', 'extra', '__proto__']) {
      const input = JSON.parse(JSON.stringify(fields)) as Record<string, unknown>;
      Object.defineProperty(input, key, { value: 2, enumerable: true });
      failure(() => solve(cursor, { fields: input }), 'INPUT_CONFLICT', `fields.${key}`);
    }
    failure(() => solve(cursor, { intent: 'unknown' }), 'UNKNOWN_INTENT');
    failure(() => solve(cursor, { expected_version: 99 }), 'VERSION_CONFLICT');
    failure(() => solve(cursor, { catalog_version: 'outdated' }), 'CATALOG_CONFLICT');
    failure(() => solve(replay([code]), { role: 'reviewer', intent: 'evaluate', fields: { summary: 's', body: 'b' } }), 'MISSING_INPUTS', 'outcome');
  });

  it.each([['direct', 'fail_design'], ['design', 'fail_code']])('blocks the actual %s/%s route gap without changing the chosen outcome', (flow, outcome) => {
    const cursor = flow === 'design' ? replay([r(1, 'architect', 'design')], flow) : replay([code], flow);
    failure(() => solve(cursor, { role: 'reviewer', intent: 'evaluate', outcome, fields: { summary: 'Real conclusion', body: 'Actual evidence' } }), 'NOT_APPLICABLE');
    expect(publicationGuidance(compiled, cursor).by_role.reviewer!.actions.find(a => a.fields.verdict === outcome)).toMatchObject({ availability: 'blocked', effect: { warning: 'OUT_OF_TABLE' } });
  });

  it.each(['待填写', 'TODO', ' TBD ', '…', '无'])('rejects placeholder commit evidence %j in initial and response deliveries', placeholder => {
    for (const [cursor, intent] of [[replay([]), 'deliver'], [replay([code, fail]), 'respond']] as const) {
      const before = structuredClone(cursor);
      failure(() => solve(cursor, { intent, fields: { summary: 'Actual code change', body: 'Executed real checks', code_changed: true, commits: ['abc123', placeholder] } }), 'MISSING_INPUTS', 'fields.commits');
      expect(cursor).toEqual(before);
    }
  });

  it.each([{ toString: 0 }, { toString: null, valueOf: null }, null, 42, false, ['executor']].map(role => ({ role })))('validates role %j without coercing it to a property key', ({ role }) => {
    const cursor = replay([r(1, 'architect', 'note')]);
    const before = structuredClone(cursor);
    let error: unknown;
    try { solve(cursor, { role: role as unknown as string }); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(IntentError);
    expect(error).toMatchObject({ code: 'INPUT_CONFLICT', details: { field: 'role', observed_version: 1, catalog_version: compiled.catalog_version, candidates: [] } });
    expect(cursor).toEqual(before);
  });

  it('requires explicit multiple targets and a primary, then fills response_refs and discharges both', () => {
    // A missing reference is now completed; missing mandatory prose still leaves the first return pending.
    const cursor = replay([code, fail, r(3, 'executor', 'revision', { body: '' }), r(4, 'reviewer', 'review', { verdict: 'fail_code', ref_version: 1 })]);
    expect(cursor.obligations.map(o => [o.source_version, o.response_version])).toEqual([[2, undefined], [4, undefined]]);
    failure(() => solve(cursor, { intent: 'respond' }), 'AMBIGUOUS_TARGET');
    const targets = cursor.obligations.map(o => o.id);
    failure(() => solve(cursor, { intent: 'respond', targets }), 'AMBIGUOUS_TARGET', 'primary_target');
    failure(() => solve(cursor, { intent: 'respond', targets: ['stale'] }), 'INVALID_TARGET');
    const result = solve(cursor, { intent: 'respond', targets, primary_target: targets[1]! });
    expect(result.input.payload).toMatchObject({ ref_version: 4, response_refs: [2] });
    const next = projectRecordRelations(compiled, cursor, [{ ...result.input, version: 5 }]);
    expect(next.obligations.map(o => o.response_version)).toEqual([5, 5]);
    expect(next).toEqual(projectRecordRelations(compiled, initialRelations(compiled, 'direct'), [...Object.values(cursor.sources).map(s => s.record), { ...result.input, version: 5 }]));
  });

  it('resolves every nonblocked action exposed by read using its intent and id', () => {
    const histories = [replay([]), replay([], 'full'), replay([], 'design'), replay([], 'solo'), replay([code]), replay([code, fail]),
      replay([code, r(2, 'reviewer', 'review', { verdict: 'pass', ref_version: 1 })]), replay([r(1, 'human', 'decision', { decision: 'close' })])];
    let count = 0;
    for (const cursor of histories) for (const [role, group] of Object.entries(publicationGuidance(compiled, cursor).by_role)) for (const action of group.actions.filter(a => a.availability !== 'blocked')) {
      const form = compiled.catalog.forms.find(f => f.id === action.form_id)!;
      const set = compiled.catalog.outcomes.find(s => s.id === form.outcome_set);
      const input = form.code_evidence ? fields : { summary: 'Actual', body: 'Actual evidence' };
      const result = solve(cursor, { role, intent: action.intent, targets: [action.id], fields: input, ...(set ? { outcome: String(action.fields[set.field]) } : {}) });
      expect(result.resolved.form_id).toBe(action.form_id); count++;
    }
    expect(count).toBeGreaterThan(40);
  });

  it('has no business-name literals in the resolver', async () => {
    const forbidden = new Set([...Object.keys(compiled.machine.initial), ...Object.keys(compiled.machine.waiting), ...compiled.catalog.roles.map(r => r.id), ...compiled.catalog.envelopes.map(e => e.content_type), ...compiled.machine.rules.map(r => r.id)]);
    forbidden.delete('decision');
    const file = 'src/hub/publish-intent.ts';
    const ast = ts.createSourceFile(file, await readFile(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => { if (ts.isStringLiteralLike(node)) expect(forbidden.has(node.text), node.text).toBe(false); ts.forEachChild(node, visit); }; visit(ast);
  });

  it('assembles from completely renamed vocabulary with an additional fictional role', () => {
    const { catalog, machine } = compiled;
    const names = new Set([...Object.keys(machine.initial), ...Object.keys(machine.waiting), ...Object.values(machine.waiting), ...catalog.roles.map(r => r.id),
      ...catalog.forms.flatMap(f => [f.id, f.family, f.intent]), ...catalog.envelopes.flatMap(e => [e.id, e.content_type]), ...catalog.body_templates,
      ...catalog.outcomes.flatMap(s => [s.id, ...s.outcomes.map(o => o.value)]), ...machine.rules.map(r => r.id)]);
    const mapping = new Map([...names].map((v, i) => [v, `symbol_${i}`])); const n = (v: string) => mapping.get(v) ?? v;
    const changed: CatalogMachine = { initial: Object.fromEntries(Object.entries(machine.initial).map(([f, s]) => [n(f), n(s)])), waiting: Object.fromEntries(Object.entries(machine.waiting).map(([s, w]) => [n(s), n(w)])),
      rules: machine.rules.map(r => ({ ...r, id: n(r.id), authors: [...r.authors.map(n), ...(r.authors.includes('architect') ? ['fictional'] : [])], ...(r.to ? { to: n(r.to) } : {}), when: { ...r.when, ...(r.when.flow ? { flow: r.when.flow.map(n) } : {}), ...(r.when.status ? { status: r.when.status.map(n) } : {}), ...(r.when.role ? { role: n(r.when.role) } : {}), ...(r.when.content_type ? { content_type: n(r.when.content_type) } : {}), ...(r.when.verdict ? { verdict: r.when.verdict.map(n) } : {}), ...(r.when.decision ? { decision: r.when.decision.map(n) } : {}) } })) };
    const data: RecordCatalog = { ...catalog, roles: [...catalog.roles.map(r => ({ ...r, id: n(r.id), waiting_for: n(r.waiting_for) })), { id: 'fictional', waiting_for: 'fictional-route', label: 'Fictional', human: false }],
      forms: catalog.forms.map(f => ({ ...f, id: n(f.id), family: n(f.family), intent: n(f.intent), authors: [...f.authors.map(n), ...(f.authors.includes('architect') ? ['fictional'] : [])], envelope: n(f.envelope), body_template: n(f.body_template), ...(f.outcome_set ? { outcome_set: n(f.outcome_set) } : {}), ...(f.outcome_values ? { outcome_values: f.outcome_values.map(n) } : {}) })),
      envelopes: catalog.envelopes.map(e => ({ ...e, id: n(e.id), content_type: n(e.content_type) })), body_templates: catalog.body_templates.map(n), outcomes: catalog.outcomes.map(s => ({ ...s, id: n(s.id), outcomes: s.outcomes.map(o => ({ ...o, value: n(o.value), ...(o.response ? { response: { ...o.response, families: o.response.families.map(n) } } : {}) })) })),
      bindings: catalog.bindings.map(b => ({ ...b, rule_id: n(b.rule_id), forms: b.forms.map(n) })), dependencies: catalog.dependencies.map(d => ({ form: n(d.form), requires: n(d.requires) })) };
    const c = compileCatalog(changed, data);
    for (const role of [n('architect'), 'fictional']) {
      const relations = initialRelations(c, n('full'));
      const result = resolveIntent(c, { relations, warnings: [] }, { ...req(relations), role, intent: n('deliver'), fields: { summary: 'Actual', body: 'Actual evidence' }, catalog_version: c.catalog_version });
      expect(result.input.content_type).toBe(n('design'));
    }
    const records = [r(1, n('executor'), n('code_changes')), r(2, n('reviewer'), n('review'), { verdict: n('fail_code'), ref_version: 1 })];
    const relations = projectRecordRelations(c, initialRelations(c, n('direct')), records);
    const result = resolveIntent(c, { relations, warnings: [] }, { ...req(relations), role: n('executor'), intent: n('respond'), catalog_version: c.catalog_version });
    expect(result.input).toMatchObject({ content_type: n('revision'), payload: { ref_version: 2 } });
  });
});
