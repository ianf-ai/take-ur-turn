import { describe, it, expect } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import ts from 'typescript';
import { FOLD_MACHINE } from '../../../src/hub/publication-protocol.js';
import { FOLD_RULES, matchFoldRuleIn, waitingFor, type FoldRule } from '../../../src/hub/fold-rules.js';
import { foldOntoCursor } from '../../../src/hub/state-machine.js';
import { projectHostProtocol, matchesHostCondition, type HostMachine, type HostVocabulary } from '../../../src/skill-engine/host-protocol.js';
import { renderHostSkill } from '../../../src/skill-engine/host-skill.js';
import { loadWorkflowSnapshot } from '../../../src/hub/workflow-snapshot.js';
import { renderBuiltinHostSkill, renderWorkflowHostSkill } from '../../../src/core/cli/builtin-host-skill.js';
import { HOST_VOCABULARY } from '../../../src/core/cli/builtin-host-skill.js';
import { RECORD_CATALOG } from '../../../src/hub/record-catalog-data.js';
import type { RecordCatalog } from '../../../src/protocol/record-catalog.js';
import type { ContextRecord, Flow, Status, Warning } from '../../../src/protocol/types.js';
const copy = (): HostMachine => structuredClone(FOLD_MACHINE);
const attention: Record<string, string> = Object.fromEntries(Object.keys(FOLD_MACHINE.waiting).map(status => [status, waitingFor(status as Status, true)]));
const render = (m: HostMachine, v = HOST_VOCABULARY, a = attention, c: RecordCatalog = RECORD_CATALOG) => renderHostSkill('', m, v, a, c);

// Inspect every logic file, including future additions. The vocabulary file is
// the sole data exception. `decision` in the field-schema tuple is a field name,
// not the content-type value that happens to have the same spelling.
const names = new Set(['flows', 'states', 'roles', 'content_type'].flatMap(key => Object.keys(HOST_VOCABULARY[key as keyof HostVocabulary])));
function embeddedNames(source: string): string[] {
  const file = ts.createSourceFile('logic.ts', source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isIdentifier(node) && node.text !== 'decision' && names.has(node.text)) found.push(node.text);
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      const owner = node.parent && ts.isAsExpression(node.parent.parent) ? node.parent.parent.parent : node.parent?.parent;
      const schemaField = node.parent && ts.isArrayLiteralExpression(node.parent)
        && owner && ts.isVariableDeclaration(owner) && owner.name.getText(file) === 'fields'
        && node.parent.elements.every(e => ts.isStringLiteral(e) && ['flow', 'status', 'role', 'content_type', 'ack', 'verdict', 'decision'].includes(e.text));
      if (!schemaField) for (const token of node.text.match(/[A-Za-z_][A-Za-z0-9_-]*/g) ?? []) if (names.has(token)) found.push(token);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return found;
}
function logicFiles(dir: URL): URL[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? logicFiles(new URL(`${entry.name}/`, dir))
    : entry.name.endsWith('.ts') && entry.name !== 'host-protocol-data.ts' ? [new URL(entry.name, dir)] : []);
}

describe('Host protocol from complete ordered rules', () => {
  it('keeps role, state, flow and content-type names in vocabulary data across the engine directory', () => {
    for (const file of logicFiles(new URL('../../../src/skill-engine/', import.meta.url))) {
      expect(embeddedNames(readFileSync(file, 'utf8')), file.pathname).toEqual([]);
    }
    for (const name of names) {
      expect(embeddedNames(`const hardcoded = '${name}';`)).toContain(name);
      expect(embeddedNames('const prose = `mentions ' + name + '`;')).toContain(name);
      if (name !== 'decision') expect(embeddedNames(`const value = machine.${name};`)).toContain(name);
    }
  });

  it('pins runtime card bytes to the previous three-card content', () => {
    expect(render(FOLD_MACHINE)).toBe(readFileSync(new URL('./host-protocol.snapshot.md', import.meta.url), 'utf8'));
  });

  it('keeps task-free legacy card bytes while task cards follow their frozen approval target', async () => {
    const legacy = await loadWorkflowSnapshot('.context-hub', undefined, 'direct', true);
    const current = await loadWorkflowSnapshot('.context-hub', undefined, 'direct');
    const previous = readFileSync(new URL('./host-protocol.snapshot.md', import.meta.url), 'utf8');
    expect(renderBuiltinHostSkill('')).toBe(previous);
    expect(renderWorkflowHostSkill('', legacy)).toBe(previous);
    const cards = renderWorkflowHostSkill('', current);
    expect(cards).not.toContain('已验收（approved）');
    expect(cards).toContain('进入已关闭（closed）');
    expect(cards.match(/^### /gm)).toHaveLength(3);
    const changed = structuredClone(current);
    Object.assign(changed.rules.find(rule => rule.id === 'reject-revise')!, { to: 'closed' });
    expect(renderWorkflowHostSkill('', changed)).not.toBe(cards);
    expect(renderWorkflowHostSkill('', current)).toBe(cards);
  });

  it('renders only three compact cards with no incoming edges, holds or ordered rule inventory', () => {
    const text = render(FOLD_MACHINE);
    expect(text.match(/^### /gm)).toHaveLength(3);
    expect(text.split('\n').length).toBeLessThanOrEqual(45);
    for (const removed of ['正常进入', '正常保持', '诊断进入', '诊断保持', '有序规则与例外']) expect(text).not.toContain(removed);
    const changed = copy();
    Object.assign(changed.rules.find(row => row.id === 'reject-revise')!, { to: 'approved' });
    expect(render(changed).split('### 人的动作、条件与警告')[1]).not.toContain('进入修订中（revising）');
    Object.assign(changed.waiting, { designing: 'agent:executor' });
    expect(render(changed)).toContain('先由执行者接手');
    expect(render(changed)).toContain('| 设计中（designing） | 执行者 | 人 |');
    const rerouted = { ...attention, designing: 'agent:reviewer' };
    expect(render(changed, HOST_VOCABULARY, rerouted)).toContain('| 设计中（designing） | 执行者 | 评审者 |');
  });

  it('matches every predicate class and every rule against real matching and folding, including abnormal authors and positions', () => {
    const view = projectHostProtocol(FOLD_MACHINE, attention), hits = new Set<string>();
    const values = (key: 'content_type' | 'verdict' | 'decision') => [...new Set(FOLD_RULES.flatMap(row => row.when[key] ?? [])), null];
    const roles = [...view.roles, null];
    const ordinary: Warning = { version: 0, code: 'VERSION_GAP' }, gate: Warning = { version: 0, code: 'OUT_OF_TABLE' };
    for (const flow of Object.keys(FOLD_MACHINE.initial) as Flow[]) for (const state of view.states)
      for (const role of roles) for (const content_type of values('content_type')) for (const ack of [true, false])
        for (const verdict of values('verdict')) for (const decision of values('decision')) {
          const input = { flow, status: state.status, role, content_type, ack, verdict, decision };
          const record = { version: 1, task_id: 'probe', role, content_type, payload: { ack, verdict, decision } } as ContextRecord;
          const row = matchFoldRuleIn(FOLD_MACHINE.rules, state.status as Status, record, flow)!; // the real table always has a fallback row
          hits.add(row.id);
          const selected = state.options.filter(o => o.when_any.some(c => matchesHostCondition(c, input)));
          assert.equal(selected.length, 1, JSON.stringify(input));
          const option = selected[0]!;
          assert.equal(option.rule_id, row.id);
          assert.equal(option.author_allowed, row.authors.some(author => author === role));
          assert.deepEqual(option.effect, { next_status: row.to ?? state.status, warning: row.warning ?? null, retain_warnings: row.retainWarnings ?? 'all', review_gate: row.reviewGate ?? false });
          const cursor = foldOntoCursor({ status: state.status as Status, prevVersion: 0, warnings: [ordinary, gate], reviewGateWarnings: [gate] }, [record], flow);
          const keep = row.retainWarnings === 'none' ? [] : row.retainWarnings === 'other' ? [ordinary] : row.retainWarnings === 'review-gate' ? [gate] : [ordinary, gate];
          assert.deepEqual(cursor.warnings, [...keep, ...(row.warning ? [{ version: 1, code: row.warning }] : [])]);
          assert.equal(cursor.status, option.effect.next_status);
          assert.equal(cursor.waiting_for, waitingFor(cursor.status, cursor.warnings.length > 0));
        }
    expect([...hits].sort()).toEqual(FOLD_RULES.map(r => r.id).sort());
  }, 120_000);

  it('preserves nonboolean ack, missing values, noncanonical authors and version diagnostics after retention', () => {
    const view = projectHostProtocol(FOLD_MACHINE, attention);
    for (const state of view.states) for (const flow of view.flows) for (const ack of [true, false, undefined, 'true', 1]) for (const role of ['human', 'executor', 'Executor', 'custom']) {
      const record = { version: 3, role, content_type: 'note', payload: { ack } } as ContextRecord;
      const row = matchFoldRuleIn(FOLD_MACHINE.rules, state.status as Status, record, flow.flow as Flow)!; // the real table always has a fallback row
      const normalized = { flow: flow.flow, status: state.status, role: view.roles.includes(role) ? role : null, content_type: 'note', ack: ack === true, verdict: null, decision: null };
      const selected = state.options.filter(o => o.when_any.some(c => matchesHostCondition(c, normalized)));
      expect(selected.map(o => o.rule_id)).toEqual([row.id]);
      const result = foldOntoCursor({ status: state.status as Status, prevVersion: 0, warnings: [], reviewGateWarnings: [] }, [record], flow.flow as Flow);
      expect(result.warnings.some(w => w.code === 'VERSION_GAP')).toBe(true);
    }
  });

  it('computes first roles and complete reachable lineups, including rejection loops', () => {
    const view = projectHostProtocol(FOLD_MACHINE, attention);
    expect(view.flows.map(f => [f.flow, f.first, [...f.participants].sort()])).toEqual([
      ['full', 'agent:architect', ['architect', 'executor', 'reviewer']], ['direct', 'agent:executor', ['executor', 'reviewer']],
      ['solo', 'agent:executor', ['executor']], ['design', 'agent:architect', ['architect', 'reviewer']],
    ]);
    const m = copy();
    Object.assign(m.rules.find(r => r.id === 'code-review')!, { to: 'pending_approval' });
    expect(projectHostProtocol(m, attention).flows.find(f => f.flow === 'direct')!.participants).toContain('reviewer');
    for (const row of m.rules) if (row.to === 'reviewing') Object.assign(row, { to: 'pending_approval' });
    expect(projectHostProtocol(m, attention).flows.find(f => f.flow === 'direct')!.participants).not.toContain('reviewer');
  });

  it('changes real prose for targets, predicates, authors, order, warning policy, initial positions and routes', () => {
    const base = render(FOLD_MACHINE), source = readFileSync(new URL('../../../src/skill-engine/host-protocol.ts', import.meta.url), 'utf8');
    const variants: ((m: HostMachine) => void)[] = [
      m => Object.assign(m.rules.find(r => r.id === 'reject-revise')!, { to: 'approved' }),
      m => Object.assign(m.rules.find(r => r.id === 'ack-note')!.when, { ack: 'not-true' }),
      m => Object.assign(m.rules.find(r => r.id === 'approve')!, { authors: ['architect'] }),
      m => { const rows = m.rules as FoldRule[]; rows.unshift(rows.pop()!); },
      m => Object.assign(m.rules.find(r => r.id === 'approve')!, { retainWarnings: 'none' }),
      m => { (m.initial as Record<string, string>).full = 'implementing'; },
      m => { (m.waiting as Record<string, string>).designing = 'agent:executor'; },
      m => { (m.rules as FoldRule[]).splice(1, 1); },
      m => { (m.rules as FoldRule[]).unshift({ id: 'shadow', authors: ['human'], when: {}, to: 'approved' }); },
    ];
    for (const mutate of variants) { const m = copy(); mutate(m); expect(render(m)).not.toBe(base); }
    const changed = copy(); Object.assign(changed.rules.find(r => r.id === 'reject-revise')!, { to: 'approved' });
    expect(render(changed)).toContain('进入已验收（approved）；');
    expect(render(changed).split('### 人的动作、条件与警告')[1]).not.toContain('进入修订中（revising）');
    expect(render(FOLD_MACHINE)).toBe(base);
    expect(readFileSync(new URL('../../../src/skill-engine/host-protocol.ts', import.meta.url), 'utf8')).toBe(source);
  });

  it('renames every flow, state, role and rule id using data alone, and accepts an added flow/state/role', () => {
    const original = copy(), v = structuredClone(HOST_VOCABULARY);
    const rename = (key: string) => `renamed-${key}`;
    const machine = { initial: Object.fromEntries(Object.entries(original.initial).map(([f,s]) => [rename(f), rename(s)])),
      waiting: Object.fromEntries(Object.entries(original.waiting).map(([s,r]) => [rename(s), r.startsWith('agent:') ? `agent:${rename(r.slice(6))}` : r])),
      rules: original.rules.map(row => ({ ...row, id: rename(row.id), authors: row.authors.map(rename), when: { ...row.when,
        ...(row.when.flow ? { flow: row.when.flow.map(rename) } : {}), ...(row.when.status ? { status: row.when.status.map(rename) } : {}), ...(row.when.role ? { role: rename(row.when.role) } : {}) }, ...(row.to ? { to: rename(row.to) } : {}) })) } as unknown as HostMachine;
    for (const key of ['flows', 'states', 'roles'] as const) v[key] = Object.fromEntries(Object.entries(v[key]).map(([k,value]) => [rename(k), value])) as never;
    v.routes = Object.fromEntries(Object.entries(v.routes).map(([key,value]) => [key.startsWith('agent:') ? `agent:${rename(key.slice(6))}` : key, { ...value, ...(value.role ? { role: rename(value.role) } : {}) }]));
    const a = Object.fromEntries(Object.keys(machine.waiting).map(s => [s, 'human']));
    const catalog = structuredClone(RECORD_CATALOG) as unknown as RecordCatalog;
    catalog.bindings.forEach(b => Object.assign(b, { rule_id: rename(b.rule_id) }));
    catalog.forms.forEach(f => Object.assign(f, { authors: f.authors.map(rename) }));
    const text = render(machine, v, a, catalog);
    for (const key of [...Object.keys(original.initial), ...Object.keys(original.waiting), ...Object.entries(HOST_VOCABULARY.roles).filter(([, v]) => v.kind === 'worker').map(([key]) => key)]) expect(text).toContain(`（${rename(key)}）`);
    for (const f of projectHostProtocol(machine, a).flows) expect(f.participants.every(r => r.startsWith('renamed-'))).toBe(true);
    const added = copy(), vocab: HostVocabulary = structuredClone(HOST_VOCABULARY);
    Object.assign(added.initial, { extra: 'new-state' }); Object.assign(added.waiting, { 'new-state': 'agent:helper' });
    (added.rules as FoldRule[]).unshift({ id: 'new-rule', authors: ['helper'], when: { flow: ['extra'], status: ['new-state'], content_type: 'note' }, to: 'closed' } as unknown as FoldRule);
    vocab.flows.extra = '新增流程'; vocab.states['new-state'] = '新增状态'; vocab.roles.helper = { label: '帮手', kind: 'worker' }; vocab.routes['agent:helper'] = { label: '帮手', role: 'helper' };
    const extraAttention = { ...attention, 'new-state': 'human' };
    expect(render(added, vocab, extraAttention)).toContain('新增流程（extra）从新增状态（new-state）开始，先由帮手接手');
    expect(projectHostProtocol(added, extraAttention).flows.at(-1)!.participants).toEqual(['helper']);
  });

  it('fails explicitly for missing initial, routes, vocabulary and unknown predicates/effects', () => {
    const bad = copy(); delete (bad.initial as Record<string,string>).full;
    expect(() => render(bad)).toThrow('Missing initial');
    const missing = copy(); delete (missing.waiting as Record<string,string>).closed;
    expect(() => render(missing)).toThrow('Missing route');
    expect(() => projectHostProtocol(FOLD_MACHINE, {})).toThrow('Missing route');
    const words = structuredClone(HOST_VOCABULARY); delete words.states.closed;
    expect(() => render(FOLD_MACHINE, words)).toThrow('Missing state vocabulary');
    const unknown = copy(); Object.assign(unknown.rules[0]!.when, { future: true });
    expect(() => render(unknown)).toThrow('Unsupported fold predicate');
    const effect = copy(); Object.assign(effect.rules[0]!, { future: true });
    expect(() => render(effect)).toThrow('Unsupported fold effect');
  });

  it('renders withdrawal from lifecycle and effective predicates, preserving complement ack and reachability', () => {
    const base = render(copy());
    const notes = base.split('\n').filter(line => line.startsWith('收回交付：'));
    expect(notes).toHaveLength(2);
    expect(notes[0]).toContain('full'); expect(notes[0]).toContain('direct');
    expect(notes[0]).not.toContain('solo'); expect(notes[0]).not.toContain('design）');
    expect(notes[0]).toContain('非布尔 true（含 false、缺失和其他值）');
    expect(notes[1]).toContain('正常路径不到该状态');
    expect(base).toContain('表外记录仍落盘，并叠加 needs_attention');
    const m = copy(), c: RecordCatalog = structuredClone(RECORD_CATALOG);
    const envelope = c.envelopes.find(e => e.id === c.forms.find(f => f.intent === 'withdraw')!.envelope)!;
    Object.assign(envelope, { constants: { ack: true } });
    expect(render(m, HOST_VOCABULARY, attention, c)).toBe(base);
    const binding = c.bindings.find(b => b.lifecycle.includes('withdrawal'))!;
    const row = m.rules.find(r => r.id === binding.rule_id)!;
    Object.assign(row, { id: 'renamed-withdrawal', to: 'implementing', retainWarnings: 'none' });
    Object.assign(binding, { rule_id: row.id });
    Object.assign(row.when, { ack: 'true', role: 'reviewer' });
    Object.assign(row, { authors: ['reviewer'] });
    Object.assign(c.forms.find(f => f.intent === 'withdraw')!, { authors: ['reviewer'] });
    const changed = render(m, HOST_VOCABULARY, attention, c).split('\n').filter(l => l.startsWith('收回交付：')).join('\n');
    expect(changed).toContain('由评审者（reviewer）');
    expect(changed).toContain('ack 为布尔 true'); expect(changed).not.toContain('ack 为非布尔');
    expect(changed).toContain('进入实现中（implementing）；清除此前全部警告');
    (m.rules as FoldRule[]).unshift({ id: 'shadow-withdrawal', authors: [], when: { content_type: 'note' } });
    expect(render(m, HOST_VOCABULARY, attention, c)).not.toContain('收回交付：');
    const missing = structuredClone(RECORD_CATALOG) as RecordCatalog;
    Object.assign(missing, { bindings: missing.bindings.filter(b => !b.lifecycle.includes('withdrawal')) });
    expect(() => render(copy(), HOST_VOCABULARY, attention, missing)).toThrow('Missing withdrawal');
  });

  it('includes a fifth flow and extra withdrawal author from injected declarations', () => {
    const m = copy(), v = structuredClone(HOST_VOCABULARY), c: RecordCatalog = structuredClone(RECORD_CATALOG);
    Object.assign(m.initial, { extra: 'reviewing' });
    v.flows.extra = '额外流程'; v.roles.helper = { label: '帮手', kind: 'worker' };
    const binding = c.bindings.find(b => b.lifecycle.includes('withdrawal'))!;
    const rule = m.rules.find(row => row.id === binding.rule_id)!;
    Object.assign(rule, { authors: ['helper'] });
    Object.assign(rule.when, { flow: ['extra'], role: 'helper' });
    Object.assign(c.forms.find(f => f.intent === 'withdraw')!, { authors: ['helper'] });
    const text = render(m, v, attention, c).split('\n').filter(l => l.startsWith('收回交付：'));
    expect(text).toHaveLength(1);
    expect(text[0]).toContain('额外流程（extra）'); expect(text[0]).toContain('由帮手（helper）');
    expect(text[0]).toContain('此处为正常可达范围');
  });

  it('keeps different person permissions and correlated flow/state conditions in separate sentences', () => {
    const m = copy(), v = structuredClone(HOST_VOCABULARY);
    v.roles.delegate = { label: '受托人', kind: 'person' };
    (m.rules as FoldRule[]).unshift(...([
      { id: 'delegate-a', authors: ['delegate'], when: { flow: ['full'], status: ['implementing'], role: 'delegate', content_type: 'decision', decision: ['approve'] }, to: 'approved' },
      { id: 'delegate-b', authors: ['delegate'], when: { flow: ['direct'], status: ['designing'], role: 'delegate', content_type: 'decision', decision: ['approve'] }, to: 'approved' },
    ] as unknown as FoldRule[]));
    const text = render(m, v).split('### 人的动作、条件与警告')[1]!;
    const delegated = text.split('\n').filter(l => l.includes('受托人（delegate）'));
    expect(delegated).toHaveLength(2);
    expect(delegated.some(l => l.includes('full') && l.includes('implementing') && !l.includes('direct'))).toBe(true);
    expect(delegated.some(l => l.includes('direct') && l.includes('designing') && !l.includes('full'))).toBe(true);
    expect(text).not.toContain('为〔'); expect(text).not.toContain('，且');
    for (const row of m.rules) Object.assign(row, { authors: row.authors.filter(role => String(role) !== 'human' && String(role) !== 'delegate') });
    expect(render(m, v)).toContain('| 无适用的人的动作 | 无 |');
  });
});
