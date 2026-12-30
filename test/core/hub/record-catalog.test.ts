import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
import type { CatalogMachine, RecordCatalog } from '../../../src/protocol/record-catalog.js';
import { RECORD_CATALOG } from '../../../src/hub/record-catalog-data.js';
import { compileCatalog } from '../../../src/hub/record-catalog.js';
import { authorsForBinding } from '../../../src/hub/catalog-authors.js';
import { FOLD_MACHINE, machinePositions, publicationOptions } from '../../../src/hub/publication-protocol.js';
import { matchFoldRuleIn } from '../../../src/hub/fold-rules.js';

type Mutable<T> = { -readonly [K in keyof T]: T[K] extends readonly unknown[] ? Mutable<T[K][number]>[] : T[K] extends object ? Mutable<T[K]> : T[K] };
const copy = () => ({ machine: structuredClone(FOLD_MACHINE) as unknown as Mutable<CatalogMachine>, catalog: structuredClone(RECORD_CATALOG) as unknown as Mutable<RecordCatalog> });
const base = compileCatalog(FOLD_MACHINE, RECORD_CATALOG);
const codes = (m: CatalogMachine, c: RecordCatalog) => compileCatalog(m, c).diagnostics.map(d => d.code);

function rename(machine: CatalogMachine, catalog: RecordCatalog) {
  const names = new Set<string>([
    ...Object.keys(machine.initial), ...Object.keys(machine.waiting), ...Object.values(machine.waiting),
    ...catalog.roles.map(x => x.id), ...catalog.forms.flatMap(x => [x.id, x.family, x.intent]),
    ...catalog.envelopes.flatMap(x => [x.id, x.content_type]), ...catalog.body_templates,
    ...catalog.outcomes.flatMap(x => [x.id, ...x.outcomes.map(o => o.value)]), ...machine.rules.map(x => x.id),
  ]);
  const mapping = new Map([...names].map((name, i) => [name, `token_${i}`]));
  const n = (s: string) => mapping.get(s) ?? s;
  const m: CatalogMachine = {
    initial: Object.fromEntries(Object.entries(machine.initial).map(([f, s]) => [n(f), n(s)])),
    waiting: Object.fromEntries(Object.entries(machine.waiting).map(([s, w]) => [n(s), n(w)])),
    rules: machine.rules.map(r => ({ ...r, id: n(r.id), authors: r.authors.map(n), ...(r.to ? { to: n(r.to) } : {}), when: {
      ...r.when,
      ...(r.when.flow ? { flow: r.when.flow.map(n) } : {}), ...(r.when.status ? { status: r.when.status.map(n) } : {}),
      ...(r.when.role ? { role: n(r.when.role) } : {}), ...(r.when.content_type ? { content_type: n(r.when.content_type) } : {}),
      ...(r.when.verdict ? { verdict: r.when.verdict.map(n) } : {}), ...(r.when.decision ? { decision: r.when.decision.map(n) } : {}),
    } })),
  };
  const c: RecordCatalog = {
    ...catalog,
    roles: catalog.roles.map(r => ({ ...r, id: n(r.id), waiting_for: n(r.waiting_for) })),
    forms: catalog.forms.map(f => ({ ...f, id: n(f.id), authors: f.authors.map(n), family: n(f.family), intent: n(f.intent), envelope: n(f.envelope), body_template: n(f.body_template),
      ...(f.outcome_set ? { outcome_set: n(f.outcome_set) } : {}), ...(f.outcome_values ? { outcome_values: f.outcome_values.map(n) } : {}) })),
    envelopes: catalog.envelopes.map(e => ({ ...e, id: n(e.id), content_type: n(e.content_type), constants: Object.fromEntries(Object.entries(e.constants).map(([k, v]) => [k, typeof v === 'string' ? n(v) : v])) })),
    body_templates: catalog.body_templates.map(n),
    outcomes: catalog.outcomes.map(o => ({ ...o, id: n(o.id), outcomes: o.outcomes.map(v => ({ ...v, value: n(v.value), ...(v.response ? { response: { ...v.response, families: v.response.families.map(n) } } : {}) })) })),
    bindings: catalog.bindings.map(b => ({ ...b, rule_id: n(b.rule_id), forms: b.forms.map(n) })),
    dependencies: catalog.dependencies.map(d => ({ form: n(d.form), requires: n(d.requires) })),
  };
  return { machine: m, catalog: c, n };
}

describe('record catalog and ordered-machine validation', () => {
  it('binds every production row to the sole authorship source and explicit diagnostic kind', () => {
    expect(RECORD_CATALOG.bindings).toHaveLength(FOLD_MACHINE.rules.length);
    for (const rule of FOLD_MACHINE.rules) expect(rule.authors).toEqual(authorsForBinding(RECORD_CATALOG, rule.id));
    expect(base.quality).toBe('partial');
    expect(base.diagnostics.filter(d => d.severity === 'structure')).toEqual([]);
    expect(Object.fromEntries(Object.entries(base.reachable).map(([f, ss]) => [f, ss.length]))).toEqual({ full: 7, direct: 6, solo: 4, design: 5 });
  });

  it('reports exactly the existing two conclusion gaps with their actual protected human-gate effects', () => {
    const gaps = base.diagnostics.filter(d => d.code === 'OUTCOME_ROUTE_GAP');
    expect(gaps.map(d => [d.flow, d.status, d.outcome])).toEqual([
      ['direct', 'reviewing', 'fail_design'], ['design', 'reviewing', 'fail_code'],
    ]);
    for (const gap of gaps) expect(gap.actual).toEqual({ rule_id: 'review-human-gate', next_status: 'pending_approval', waiting_for: 'human', warning: 'OUT_OF_TABLE', review_gate: true, retain_warnings: 'all' });
    expect(base.diagnostics.filter(d => d.code === 'UNREACHABLE_RULE_POSITION')).toEqual([
      expect.objectContaining({ rule_id: 'executor-note-reclaim', flow: 'solo', status: 'reviewing' }),
    ]);
    expect(base.diagnostics).toHaveLength(3);
  });

  it.each([
    ['missing envelope', (c: Mutable<RecordCatalog>) => { c.forms[0]!.envelope = 'absent'; }, 'MISSING_TEMPLATE'],
    ['missing body template', (c: Mutable<RecordCatalog>) => { c.forms[0]!.body_template = 'absent'; }, 'MISSING_TEMPLATE'],
    ['missing author', (c: Mutable<RecordCatalog>) => { c.forms[0]!.authors = []; }, 'UNKNOWN_ROLE'],
    ['dangling author', (c: Mutable<RecordCatalog>) => { c.forms[0]!.authors = ['outsider']; }, 'UNKNOWN_ROLE'],
    ['dangling field', (c: Mutable<RecordCatalog>) => { c.forms[0]!.fields.push('payload.absent'); }, 'UNKNOWN_FIELD'],
    ['missing common input', (c: Mutable<RecordCatalog>) => { c.forms[0]!.fields = []; }, 'UNKNOWN_FIELD'],
    ['unknown outcome set', (c: Mutable<RecordCatalog>) => { c.forms[0]!.outcome_set = 'absent'; }, 'UNKNOWN_OUTCOME'],
    ['unknown selection', (c: Mutable<RecordCatalog>) => { c.forms.find(f => f.id === 'human-decision')!.outcome_values = ['absent']; }, 'UNKNOWN_OUTCOME'],
    ['duplicate form', (c: Mutable<RecordCatalog>) => { c.forms.push(structuredClone(c.forms[0]!)); }, 'DUPLICATE_ID'],
    ['unbound form', (c: Mutable<RecordCatalog>) => { c.bindings.forEach(b => { b.forms = b.forms.filter(f => f !== c.forms[0]!.id); }); }, 'INVALID_BINDING'],
    ['missing rule binding', (c: Mutable<RecordCatalog>) => { c.bindings.pop(); }, 'INVALID_BINDING'],
    ['conflicting binding', (c: Mutable<RecordCatalog>) => { c.bindings.push(structuredClone(c.bindings[0]!)); }, 'DUPLICATE_ID'],
    ['incompatible template binding', (c: Mutable<RecordCatalog>) => { c.forms[0]!.envelope = 'implementation-envelope'; }, 'INVALID_BINDING'],
    ['dangling binding', (c: Mutable<RecordCatalog>) => { c.bindings[0]!.forms = ['absent']; }, 'INVALID_BINDING'],
    ['diagnostic given a form', (c: Mutable<RecordCatalog>) => { c.bindings.find(b => b.kind === 'diagnostic')!.forms = ['supplement']; }, 'INVALID_BINDING'],
    ['missing response family', (c: Mutable<RecordCatalog>) => { c.outcomes[0]!.outcomes.find(o => o.response)!.response = { families: ['absent'], followup: 'none' }; }, 'MISSING_RESPONSE_FORM'],
    ['dangling dependency', (c: Mutable<RecordCatalog>) => { c.dependencies.push({ form: 'proposal-response', requires: 'absent' }); }, 'MISSING_RESPONSE_FORM'],
    ['dependency cycle', (c: Mutable<RecordCatalog>) => { c.dependencies.push({ form: 'proposal-response', requires: 'implementation-response' }, { form: 'implementation-response', requires: 'proposal-response' }); }, 'DEPENDENCY_CYCLE'],
  ])('diagnoses structural corruption: %s', (_label, mutate, code) => {
    const { machine, catalog } = copy();
    (mutate as (c: Mutable<RecordCatalog>) => void)(catalog);
    const before = JSON.stringify(machine);
    const compiled = compileCatalog(machine, catalog);
    expect(JSON.stringify(machine)).toBe(before);
    expect(compiled.quality).toBe('unavailable');
    expect(compiled.diagnostics.map(d => d.code)).toContain(code);
  });

  it('detects unknown predicates/values without throwing or interpreting them', () => {
    for (const predicate of [{ imaginary: true }, { status: 3 }, { ack: 'maybe' }]) {
      const { machine, catalog } = copy();
      Object.assign(machine.rules[0]!.when, predicate);
      expect(codes(machine, catalog)).toContain('INVALID_PREDICATE');
    }
    const { machine, catalog } = copy();
    machine.rules.find(r => r.id === 'review-fail-code')!.when.verdict = ['undeclared'];
    expect(codes(machine, catalog)).toContain('UNKNOWN_OUTCOME');
  });

  it('finds new declared conclusions without an ignore list', () => {
    const { machine, catalog } = copy();
    catalog.outcomes[0]!.outcomes.push({ value: 'new-negative', meaning: 'new conclusion', effect: 'return', response: { families: ['implementation'], followup: 'none' } });
    const c = compileCatalog(machine, catalog);
    expect(c.diagnostics.filter(d => d.outcome === 'new-negative').map(d => d.flow)).toEqual(['full', 'direct', 'design']);
    expect(c.diagnostics.filter(d => d.outcome === 'new-negative').every(d => d.actual?.warning === 'INVALID_VERDICT')).toBe(true);
  });

  it('distinguishes a globally unreachable state, unreachable source and a completely shadowed row', () => {
    const { machine, catalog } = copy();
    machine.waiting['unreachable-new-state'] = 'agent:executor';
    machine.rules.push({ id: 'shadowed-new-row', authors: ['executor'], when: { flow: ['direct'], status: ['unreachable-new-state'], content_type: 'revision' }, to: 'reviewing' });
    catalog.bindings.push({ rule_id: 'shadowed-new-row', kind: 'normal', forms: ['implementation-response'], lifecycle: ['delivery'] });
    const c = compileCatalog(machine, catalog);
    expect(c.diagnostics).toContainEqual(expect.objectContaining({ code: 'UNREACHABLE_STATE', status: 'unreachable-new-state' }));
    expect(c.diagnostics).toContainEqual(expect.objectContaining({ code: 'UNREACHABLE_RULE_POSITION', rule_id: 'shadowed-new-row', flow: 'direct', status: 'unreachable-new-state' }));
    expect(c.diagnostics).toContainEqual(expect.objectContaining({ code: 'SHADOWED_RULE', rule_id: 'shadowed-new-row' }));
  });

  it('reports a shadowed declared position even when the shared rule still matches in another flow, including renamed machines', () => {
    const { machine, catalog } = copy();
    machine.rules.unshift({ id: 'direct-reference-intercept', authors: [], when: { flow: ['direct'], status: ['implementing'], content_type: 'design' }, warning: 'OUT_OF_TABLE' });
    catalog.bindings.push({ rule_id: 'direct-reference-intercept', kind: 'diagnostic', forms: [], lifecycle: [] });
    for (const variant of [{ machine, catalog, n: (s: string) => s }, rename(machine, catalog)]) {
      const { machine: m, catalog: c, n } = variant;
      const record = { role: n('architect'), content_type: n('design'), payload: {} };
      expect(matchFoldRuleIn(m.rules, n('implementing'), record, n('direct'))?.id).toBe(n('direct-reference-intercept'));
      expect(matchFoldRuleIn(m.rules, n('implementing'), record, n('solo'))?.id).toBe(n('reference-design'));
      const compiled = compileCatalog(m, c);
      expect(compiled.diagnostics.filter(d => d.rule_id === n('reference-design'))).toEqual([
        expect.objectContaining({ code: 'UNREACHABLE_RULE_POSITION', severity: 'semantic', rule_id: n('reference-design'), flow: n('direct'), status: n('implementing') }),
      ]);
      expect(compiled.diagnostics).toHaveLength(base.diagnostics.length + 1);
      expect(compiled.diagnostics.filter(d => d.rule_id !== n('reference-design')).map(d => d.code)).toEqual(base.diagnostics.map(d => d.code));
      expect(compiled.reachable).toEqual(Object.fromEntries(Object.entries(base.reachable).map(([flow, states]) => [n(flow), states.map(n)])));
    }
  });

  it('applies first-match before authors and rejects a diagnostic interception as a route', () => {
    const { machine, catalog } = copy();
    machine.rules.unshift({ id: 'intercept', authors: [], when: { content_type: 'review', verdict: ['fail_code'] }, to: 'approved' });
    catalog.bindings.push({ rule_id: 'intercept', kind: 'diagnostic', forms: [], lifecycle: [] });
    const c = compileCatalog(machine, catalog);
    expect(c.diagnostics).toContainEqual(expect.objectContaining({ code: 'OUTCOME_ROUTE_GAP', flow: 'full', outcome: 'fail_code', actual: expect.objectContaining({ rule_id: 'intercept', next_status: 'approved' }) }));
    expect(c.diagnostics).toContainEqual(expect.objectContaining({ code: 'SHADOWED_RULE', rule_id: 'review-fail-code' }));
  });

  it('reports every conclusion when a diagnostic intercepts the entire declared evaluation form', () => {
    const { machine, catalog } = copy();
    machine.rules.unshift({ id: 'intercept-all', authors: [], when: { content_type: 'review' }, to: 'pending_approval' });
    catalog.bindings.push({ rule_id: 'intercept-all', kind: 'diagnostic', forms: [], lifecycle: [] });
    const c = compileCatalog(machine, catalog);
    const gaps = c.diagnostics.filter(d => d.code === 'OUTCOME_ROUTE_GAP');
    expect(gaps).toHaveLength(12);
    expect(gaps.every(d => d.actual?.rule_id === 'intercept-all')).toBe(true);
    expect(new Set(gaps.map(d => d.flow))).toEqual(new Set(['full', 'direct', 'design']));
  });

  it('reports an absent reachable response even when an outcome still matches a normal row', () => {
    const { machine, catalog } = copy();
    const row = machine.rules.find(r => r.id === 'revision-review')!;
    row.when.status = ['approved'];
    row.when.flow = ['design'];
    const c = compileCatalog(machine, catalog);
    expect(c.diagnostics).toContainEqual(expect.objectContaining({ code: 'OUTCOME_ROUTE_GAP', flow: 'direct', outcome: 'fail_code', actual: expect.objectContaining({ rule_id: 'review-fail-code', warning: null }) }));
  });

  it('checks only authors whose role predicate permits the shared form at that position', () => {
    const { machine, catalog } = copy();
    catalog.roles.push({ id: 'additional-assessor', label: 'another assessor', waiting_for: 'agent:additional-assessor', human: false });
    catalog.forms.find(f => f.id === 'assessment')!.authors.push('additional-assessor');
    for (const row of machine.rules) {
      row.authors = authorsForBinding(catalog, row.id);
      if (catalog.bindings.find(b => b.rule_id === row.id)!.forms.includes('assessment')) row.when.role = 'reviewer';
    }
    expect(compileCatalog(machine, catalog).diagnostics).toEqual(base.diagnostics);
  });

  it('normalizes object key order, hashes every fact, and owns an immutable snapshot', () => {
    const { machine, catalog } = copy();
    const c = compileCatalog(machine, catalog);
    expect(c.catalog_version).toBe(base.catalog_version);
    const reordered = { ...machine, initial: Object.fromEntries(Object.entries(machine.initial).reverse()) };
    expect(compileCatalog(reordered, catalog).catalog_version).toBe(base.catalog_version);
    catalog.fields[0]!.meaning = 'changed field meaning';
    expect(compileCatalog(machine, catalog).catalog_version).not.toBe(base.catalog_version);
    expect(c.catalog.fields[0]!.meaning).toBe(RECORD_CATALOG.fields[0].meaning);
    expect(Object.isFrozen(c.catalog.forms[0]!.authors)).toBe(true);
    expect(authorsForBinding(catalog, 'missing')).toEqual([]);
  });

  it('propagates ownership from the same catalog assembly function and detects stale copies', () => {
    const { machine, catalog } = copy();
    catalog.forms.find(f => f.id === 'implementation-initial')!.authors = ['architect'];
    expect(codes(machine, catalog)).toContain('AUTHOR_MISMATCH');
    for (const row of machine.rules) row.authors = authorsForBinding(catalog, row.id);
    const c = compileCatalog(machine, catalog);
    expect(c.quality).toBe('partial');
    expect(c.machine.rules.find(r => r.id === 'code-review')!.authors).toEqual(['architect']);
    expect(c.catalog_version).not.toBe(base.catalog_version);
  });

  it('is equivariant under complete renaming, including outcomes and rule ids', () => {
    const { machine, catalog, n } = rename(FOLD_MACHINE, RECORD_CATALOG);
    const c = compileCatalog(machine, catalog);
    expect(c.quality).toBe(base.quality);
    expect(c.reachable).toEqual(Object.fromEntries(Object.entries(base.reachable).map(([f, ss]) => [n(f), ss.map(n)])));
    const shape = (d: typeof base.diagnostics[number], transform: (s: string) => string) => ({
      code: d.code, severity: d.severity, form: d.form_id && transform(d.form_id), row: d.rule_id && transform(d.rule_id),
      flow: d.flow && transform(d.flow), status: d.status && transform(d.status), outcome: d.outcome && transform(d.outcome),
      actual: d.actual && { ...d.actual, rule_id: transform(d.actual.rule_id), next_status: transform(d.actual.next_status), waiting_for: d.actual.waiting_for && transform(d.actual.waiting_for) },
    });
    expect(c.diagnostics.map(d => shape(d, x => x))).toEqual(base.diagnostics.map(d => shape(d, n)));
  });

  it('accepts a new author, record family, flow and state with no kernel edits', () => {
    const { machine, catalog } = copy();
    catalog.roles.push({ id: 'novel-author', label: 'new author', waiting_for: 'agent:novel-author', human: false });
    catalog.envelopes.push({ id: 'novel-envelope', content_type: 'novel-content', constants: {} });
    catalog.forms.push({ id: 'novel-form', label: 'new form', authors: ['novel-author'], family: 'novel-family', phase: 'initial', intent: 'novel-intent', envelope: 'novel-envelope', body_template: 'common.note', fields: ['payload.summary', 'payload.body'], reference: { target: 'none', required: false } });
    machine.initial['novel-flow'] = 'novel-state';
    machine.waiting['novel-state'] = 'agent:novel-author';
    machine.rules.unshift({ id: 'novel-rule', authors: authorsForBinding({ ...catalog, bindings: [...catalog.bindings, { rule_id: 'novel-rule', kind: 'normal', forms: ['novel-form'], lifecycle: ['delivery'] }] }, 'novel-rule'), when: { flow: ['novel-flow'], status: ['novel-state'], content_type: 'novel-content' }, to: 'closed' });
    catalog.bindings.push({ rule_id: 'novel-rule', kind: 'normal', forms: ['novel-form'], lifecycle: ['delivery'] });
    const c = compileCatalog(machine, catalog);
    expect(c.quality).toBe('partial');
    expect(c.reachable['novel-flow']).toEqual(['novel-state', 'closed']);
    expect(c.diagnostics.filter(d => d.severity === 'structure')).toEqual([]);
    const renamed = rename(machine, catalog);
    expect(compileCatalog(renamed.machine, renamed.catalog).diagnostics.map(d => d.code)).toEqual(c.diagnostics.map(d => d.code));
  });

  it('keeps business identifiers out of the compiler and authorship kernel', async () => {
    const forbidden = new Set([
      ...Object.keys(FOLD_MACHINE.initial), ...Object.keys(FOLD_MACHINE.waiting), ...RECORD_CATALOG.roles.map(r => r.id),
      ...RECORD_CATALOG.envelopes.map(e => e.content_type), ...FOLD_MACHINE.rules.map(r => r.id), ...RECORD_CATALOG.outcomes.flatMap(o => o.outcomes.map(x => x.value)),
    ]);
    // These are predicate/envelope field keys, independent of content_type values.
    forbidden.delete('decision');
    for (const file of ['record-catalog.ts', 'catalog-authors.ts']) {
      const source = await readFile(new URL(`../../../src/hub/${file}`, import.meta.url), 'utf8');
      const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node) => {
        if (ts.isStringLiteralLike(node)) expect(forbidden.has(node.text), `${file}: ${node.text}`).toBe(false);
        ts.forEachChild(node, visit);
      };
      visit(ast);
    }
  });

  it('does not mutate the machine, existing options or actual matches while compiling', () => {
    const before = JSON.stringify(FOLD_MACHINE);
    const options = machinePositions().map(p => publicationOptions(FOLD_MACHINE, p));
    compileCatalog(FOLD_MACHINE, RECORD_CATALOG);
    expect(JSON.stringify(FOLD_MACHINE)).toBe(before);
    expect(machinePositions().map(p => publicationOptions(FOLD_MACHINE, p))).toEqual(options);
    expect(matchFoldRuleIn(FOLD_MACHINE.rules, 'reviewing', { role: 'reviewer', content_type: 'review', payload: { verdict: 'fail_design' } }, 'direct')?.id).toBe('review-human-gate');
  });
});
