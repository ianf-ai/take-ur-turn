import { UNRECORDED_FLOW } from './builtin-machine.js';
/** Pure projections of the ordered fold policy. No task data or storage access. */
import type {
  ContextRecord, Flow, Status, WaitingFor, PublicationCondition,
  PublicationEffect, PublicationOptions,
} from '../protocol/types.js';
import { RECORD_CATALOG } from './record-catalog-data.js';
import { FOLD_RULES, INITIAL_STATUS, WAITING_FOR_BASE, matchFoldRuleIn, type FoldRule } from './fold-rules.js';

export interface ProtocolMachine {
  readonly roles?: readonly string[];
  readonly rules: readonly FoldRule[];
  readonly initial: Readonly<Record<Flow, Status>>;
  readonly waiting: Readonly<Record<Status, WaitingFor>>;
}
export const FOLD_MACHINE: ProtocolMachine = { rules: FOLD_RULES, initial: INITIAL_STATUS, waiting: WAITING_FOR_BASE };
export const PUBLICATION_ROLES = RECORD_CATALOG.roles.map(r => r.id);
const fields = ['content_type', 'ack', 'verdict', 'decision'] as const;
// A non-string representative of the complement class, never serialized.
const OTHER = null;
type Atom = string | boolean | null;
type Cube = Atom[][];

function validate(machine: ProtocolMachine): void {
  const ids = new Set<string>();
  for (const row of machine.rules) {
    if (!row.id || ids.has(row.id) || !Array.isArray(row.authors) || row.authors.some(r => !(machine.roles ?? PUBLICATION_ROLES).includes(r))) {
      throw new Error(`Invalid fold rule metadata: ${row.id}`);
    }
    ids.add(row.id);
    for (const [key, value] of Object.entries(row.when)) {
      if (!['flow', 'status', 'content_type', 'role', 'ack', 'verdict', 'decision'].includes(key)) {
        throw new Error(`Unsupported fold predicate: ${key}`);
      }
      if (key === 'ack' ? !['true', 'not-true'].includes(value as string)
        : ['content_type', 'role'].includes(key) ? typeof value !== 'string'
        : !Array.isArray(value) || value.some(v => typeof v !== 'string')) {
        throw new Error(`Unsupported fold predicate value: ${key}`);
      }
    }
  }
}

export function machinePositions(machine: ProtocolMachine = FOLD_MACHINE): { flow: Flow; status: Status }[] {
  validate(machine);
  const flows = new Set<Flow>(Object.keys(machine.initial) as Flow[]);
  const states = new Set<Status>(Object.keys(machine.waiting) as Status[]);
  for (const row of machine.rules) {
    row.when.flow?.forEach(f => flows.add(f));
    row.when.status?.forEach(s => states.add(s));
    if (row.to) states.add(row.to);
  }
  return [...flows].flatMap(flow => [...states].map(status => ({ flow, status })));
}
function position(machine: ProtocolMachine, input: { flow?: Flow; status: Status }): { flow: Flow; status: Status } {
  const flow = input.flow ?? UNRECORDED_FLOW;
  if (!machinePositions(machine).some(p => p.flow === flow && p.status === input.status)) {
    throw new Error(`Unknown protocol position: ${flow}/${input.status}`);
  }
  return { flow, status: input.status };
}
function effect(row: FoldRule, status: Status): PublicationEffect {
  return { next_status: row.to ?? status, warning: row.warning ?? null,
    retain_warnings: row.retainWarnings ?? 'all', review_gate: row.reviewGate ?? false };
}

/** Total record classification, including diagnostics and noncanonical authors. */
export function classifyRecord(machine: ProtocolMachine, input: { flow?: Flow; status: Status }, record: ContextRecord) {
  const { flow, status } = position(machine, input);
  const row = matchFoldRuleIn(machine.rules, status, record, flow);
  if (!row) throw new Error('Fold machine has no matching rule');
  return { rule_id: row.id, author_allowed: row.authors.some(role => role === record.role), effect: effect(row, status) };
}
function domains(machine: ProtocolMachine): Cube {
  return fields.map(field => {
    if (field === 'ack') return [true, false];
    const values = new Set<string>();
    for (const { when } of machine.rules) {
      const value = when[field];
      if (typeof value === 'string') values.add(value);
      else value?.forEach(v => values.add(v));
    }
    return [...values].sort() as Atom[];
  }).map((values, i) => fields[i] === 'ack' ? values : [...values, OTHER]);
}
/** Merge only cubes equal in all other dimensions: no Cartesian over-coverage. */
function merge(cubes: Cube[], domain: Cube): Cube[] {
  let changed: boolean;
  do {
    changed = false;
    for (let d = 0; d < fields.length; d++) {
      const groups = new Map<string, Cube>();
      for (const cube of cubes) {
        const key = JSON.stringify(cube.map((values, i) => i === d ? [] : values));
        const existing = groups.get(key);
        if (existing) {
          existing[d] = domain[d]!.filter(v => existing[d]!.includes(v) || cube[d]!.includes(v));
          changed = true;
        } else groups.set(key, cube.map(values => [...values]));
      }
      cubes = [...groups.values()];
    }
  } while (changed);
  return cubes;
}
function condition(cube: Cube, domain: Cube): PublicationCondition {
  const result: PublicationCondition = {};
  fields.forEach((field, i) => {
    const values = cube[i]!;
    if (values.length === domain[i]!.length) return;
    if (field === 'ack') result.ack = values.includes(true) ? 'true' : 'not-true';
    else result[field] = values.includes(OTHER)
      ? { not_in: domain[i]!.filter(v => !values.includes(v)) as string[] }
      : { in: values as string[] };
  });
  return result;
}

/** Match on the original role first; only then consult collaboration authors. */
export function publicationOptions(machine: ProtocolMachine, input: { flow?: Flow; status: Status }): PublicationOptions {
  const { flow, status } = position(machine, input);
  const domain = domains(machine);
  const result = Object.fromEntries((machine.roles ?? PUBLICATION_ROLES).map(role => [role, []])) as unknown as PublicationOptions;
  for (const role of machine.roles ?? PUBLICATION_ROLES) {
    const byRow = new Map<FoldRule, Cube[]>();
    for (const content_type of domain[0]!) for (const ack of domain[1]!)
      for (const verdict of domain[2]!) for (const decision of domain[3]!) {
        const record = { role, content_type, payload: { ack, verdict, decision } } as ContextRecord;
        const row = matchFoldRuleIn(machine.rules, status, record, flow);
        if (!row) throw new Error('Fold machine has no matching rule');
        if (!row.authors.includes(role)) continue;
        const cubes = byRow.get(row) ?? [];
        cubes.push([[content_type], [ack], [verdict], [decision]]);
        byRow.set(row, cubes);
      }
    for (const row of machine.rules) {
      const cubes = byRow.get(row);
      if (cubes) result[role]!.push({ rule_id: row.id, when_any: merge(cubes, domain).map(c => condition(c, domain)), effect: effect(row, status) });
    }
  }
  return result;
}
