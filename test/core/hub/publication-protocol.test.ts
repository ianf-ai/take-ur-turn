import { describe, it, expect } from 'vitest';
import assert from 'node:assert/strict';
import { FOLD_RULES, matchFoldRule } from '../../../src/hub/fold-rules.js';
import { foldOntoCursor } from '../../../src/hub/state-machine.js';
import { FOLD_MACHINE, machinePositions, PUBLICATION_ROLES, classifyRecord, publicationOptions, type ProtocolMachine } from '../../../src/hub/publication-protocol.js';
import type { ContextRecord, PublicationCondition, PublicationRole, StringCondition, Warning } from '../../../src/protocol/types.js';

function record(role: string, content_type: unknown, ack?: unknown, verdict?: unknown, decision?: unknown): ContextRecord {
  return { version: 1, task_id: 'probe', timestamp: '', role, content_type, payload: { summary: 's', body: 'b', ack, verdict, decision } } as ContextRecord;
}
function matches(c: PublicationCondition, r: ContextRecord): boolean {
  const stringMatch = (cond: StringCondition | undefined, v: unknown) => !cond || ('in' in cond ? cond.in.some(x => x === v) : !cond.not_in.some(x => x === v));
  return stringMatch(c.content_type, r.content_type) && stringMatch(c.verdict, r.payload.verdict)
    && stringMatch(c.decision, r.payload.decision) && (!c.ack || (r.payload.ack === true) === (c.ack === 'true'));
}
const copy = (): ProtocolMachine => structuredClone(FOLD_MACHINE);

describe('publication protocol from the ordered machine', () => {
  it('covers every row and predicate class against the real matcher and cursor, including warnings', () => {
    const hits = new Set<string>();
    const types = [...new Set(FOLD_RULES.flatMap(r => r.when.content_type ?? [])), 'unknown', undefined];
    const verdicts = [...new Set(FOLD_RULES.flatMap(r => r.when.verdict ?? [])), undefined, 'unknown', null];
    const decisions = [...new Set(FOLD_RULES.flatMap(r => r.when.decision ?? [])), undefined, 'unknown', 1];
    const ordinary: Warning = { version: 0, code: 'VERSION_GAP' };
    const gate: Warning = { version: 0, code: 'OUT_OF_TABLE' };
    for (const p of machinePositions()) {
      const options = JSON.parse(JSON.stringify(publicationOptions(FOLD_MACHINE, p)));
      for (const role of [...PUBLICATION_ROLES, 'custom', 'Executor']) for (const type of types)
        for (const ack of [true, false, undefined, 'true']) for (const verdict of verdicts) for (const decision of decisions) {
          const r = record(role, type, ack, verdict, decision);
          const row = matchFoldRule(p.status, r, p.flow);
          hits.add(row.id);
          const classified = classifyRecord(FOLD_MACHINE, p, r);
          assert.equal(classified.rule_id, row.id);
          assert.equal(classified.author_allowed, row.authors.some(a => a === role));
          assert.deepEqual(classified.effect, { next_status: row.to ?? p.status, warning: row.warning ?? null,
            retain_warnings: row.retainWarnings ?? 'all', review_gate: row.reviewGate ?? false });
          const folded = foldOntoCursor({ status: p.status, prevVersion: 0, warnings: [ordinary, gate], reviewGateWarnings: [gate] }, [r], p.flow);
          const keep = row.retainWarnings === 'none' ? [] : row.retainWarnings === 'other' ? [ordinary] : row.retainWarnings === 'review-gate' ? [gate] : [ordinary, gate];
          assert.deepEqual(folded.warnings, [...keep, ...(row.warning ? [{ version: 1, code: row.warning }] : [])]);
          assert.equal(folded.status, classified.effect.next_status);
          assert.equal(folded.waiting_for, folded.warnings.length ? 'human' : FOLD_MACHINE.waiting[folded.status]);
          if (PUBLICATION_ROLES.some(a => a === role)) {
            const selected = options[role].filter((o: { when_any: PublicationCondition[] }) => o.when_any.some(c => matches(c, r)));
            assert.equal(selected.length, classified.author_allowed ? 1 : 0, `${p.flow}/${p.status}/${role}/${JSON.stringify(r)}`);
            if (selected.length) assert.deepEqual({ rule_id: selected[0].rule_id, effect: selected[0].effect }, { rule_id: row.id, effect: classified.effect });
          }
        }
    }
    expect([...hits].sort()).toEqual(FOLD_RULES.map(r => r.id).sort());
  }, 120_000);

  it('preserves first-match, closed, reference design, no-history revisions and note effects', () => {
    for (const p of machinePositions()) for (const role of PUBLICATION_ROLES) {
      const options = publicationOptions(FOLD_MACHINE, p)[role]!;
      expect(options.some(o => o.when_any.some(c => matches(c, record(role, 'note', true))))).toBe(role === 'human');
      if (p.status === 'closed') expect(options.every(o => ['ordinary-note', 'ack-note', 'close'].includes(o.rule_id))).toBe(true);
    }
    expect(classifyRecord(FOLD_MACHINE, { flow: 'direct', status: 'implementing' }, record('executor', 'revision')).effect.warning).toBe('OUT_OF_TABLE');
    for (const flow of ['full', 'solo'] as const) expect(classifyRecord(FOLD_MACHINE, { flow, status: 'implementing' }, record('executor', 'revision')).effect.warning).toBeNull();
    expect(classifyRecord(FOLD_MACHINE, { flow: 'design', status: 'reviewing' }, record('reviewer', 'review', false, 'fail_code')).effect).toMatchObject({ next_status: 'pending_approval', warning: 'OUT_OF_TABLE', review_gate: true });
  });

  it('serializes deterministic complements and isolates returned objects', () => {
    const p = { flow: 'full', status: 'reviewing' } as const;
    const first = publicationOptions(FOLD_MACHINE, p);
    const before = JSON.stringify(first);
    first.executor![0]!.when_any.length = 0;
    expect(JSON.stringify(publicationOptions(FOLD_MACHINE, p))).toBe(before);
    expect(before).not.toMatch(/undefined|__other|Symbol|function/);
    expect(publicationOptions(FOLD_MACHINE, { status: 'reviewing' })).toEqual(publicationOptions(FOLD_MACHINE, p));
    expect(() => publicationOptions(FOLD_MACHINE, { flow: 'invalid', status: 'reviewing' } as never)).toThrow('Unknown protocol position');
    expect(() => publicationOptions(FOLD_MACHINE, { flow: 'full', status: 'invalid' } as never)).toThrow('Unknown protocol position');
    const bad = copy();
    (bad.rules[0]!.when as Record<string, unknown>).future = true;
    expect(() => publicationOptions(bad, p)).toThrow('Unsupported fold predicate');
  });

  it('propagates targets, conditions, order, authors, insertion, deletion and shadowing without handwritten edits', () => {
    const p = { flow: 'full', status: 'implementing' } as const;
    const base = JSON.stringify(publicationOptions(FOLD_MACHINE, p));
    const variants = [
      (m: ProtocolMachine) => { Object.assign(m.rules.find(r => r.id === 'code-review')!, { to: 'pending_approval' }); },
      (m: ProtocolMachine) => { Object.assign(m.rules.find(r => r.id === 'code-review')!.when, { content_type: 'revision' }); },
      (m: ProtocolMachine) => { Object.assign(m.rules.find(r => r.id === 'code-review')!, { authors: ['architect'] }); },
      (m: ProtocolMachine) => { const rows = m.rules as typeof FOLD_RULES[number][]; rows.unshift(rows.pop()!); },
      (m: ProtocolMachine) => { (m.rules as typeof FOLD_RULES[number][]).unshift({ id: 'new-normal', authors: ['executor'], when: { content_type: 'revision' }, to: 'approved' }); },
      (m: ProtocolMachine) => { (m.rules as typeof FOLD_RULES[number][]).splice(m.rules.findIndex(r => r.id === 'code-review'), 1); },
    ];
    for (const mutate of variants) {
      const machine = copy(); mutate(machine);
      expect(JSON.stringify(publicationOptions(machine, p))).not.toBe(base);
    }
    const added = copy();
    (added.rules as typeof FOLD_RULES[number][]).unshift({ id: 'complement-probe', authors: ['executor'], when: { verdict: ['new-value'], decision: ['new-decision'] } });
    const options = publicationOptions(added, p).executor!;
    for (const verdict of [undefined, 'new-value', 1, true, 'pass']) for (const decision of ['new-decision', false, undefined, 'close']) {
      const r = record('executor', 'revision', undefined, verdict, decision);
      const found = options.find(o => o.when_any.some(c => matches(c, r)));
      const c = classifyRecord(added, p, r);
      expect(found?.rule_id).toBe(c.author_allowed ? c.rule_id : undefined);
    }
  });

});
