/** Pure catalog compiler. It interprets structure tags and the real ordered matcher;
 * no workflow, author, record or rule name is engine vocabulary. */
import { createHash } from 'node:crypto';
import type {
  CatalogDiagnostic, CatalogDiagnosticCode, CatalogForm, CatalogMachine, CatalogOutcome,
  CatalogRule, CompiledCatalog, RecordCatalog,
} from '../protocol/record-catalog.js';
import { matchFoldRuleIn } from './fold-rules.js';
import { authorsForBinding } from './catalog-authors.js';

const predicateKeys = ['flow', 'status', 'content_type', 'role', 'ack', 'verdict', 'decision'];
const payloadKeys = ['ack', 'verdict', 'decision'];
const nonempty = (s: unknown): s is string => typeof s === 'string' && s.trim().length > 0;
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  return JSON.stringify(value);
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
interface Candidate {
  form: CatalogForm;
  outcome?: CatalogOutcome;
  record: { role: string; content_type: string; payload: Record<string, unknown> };
}

/** Structure errors disable only consumers of this compiled catalog. Semantic
 * gaps remain local diagnostics; neither class is a fold warning or write gate. */
export function compileCatalog(machineInput: CatalogMachine, catalogInput: RecordCatalog): CompiledCatalog {
  // A compiled version owns its data, so callers cannot invalidate its digest/indexes.
  const machine = structuredClone(machineInput);
  const catalog = structuredClone(catalogInput);
  const diagnostics: CatalogDiagnostic[] = [];
  const report = (severity: CatalogDiagnostic['severity'], code: CatalogDiagnosticCode, message: string, detail: Omit<CatalogDiagnostic, 'severity' | 'code' | 'message'> = {}) => {
    diagnostics.push({ severity, code, message, ...detail });
  };
  const bad = (code: CatalogDiagnosticCode, message: string, detail: Omit<CatalogDiagnostic, 'severity' | 'code' | 'message'> = {}) => report('structure', code, message, detail);
  function unique(values: readonly string[], what: string) {
    const seen = new Set<string>();
    for (const value of values) {
      if (!nonempty(value) || seen.has(value)) bad('DUPLICATE_ID', `${what}: empty or duplicate identifier ${value}`);
      seen.add(value);
    }
  }
  unique(catalog.roles.map(v => v.id), 'roles');
  unique(catalog.roles.map(v => v.waiting_for), 'role routes');
  unique(catalog.fields.map(v => v.path), 'fields');
  unique(catalog.outcomes.map(v => v.id), 'outcome sets');
  unique(catalog.envelopes.map(v => v.id), 'envelopes');
  unique(catalog.body_templates, 'body templates');
  unique(catalog.forms.map(v => v.id), 'forms');
  unique(catalog.bindings.map(v => v.rule_id), 'bindings');
  unique(machine.rules.map(v => v.id), 'rules');
  if (!catalog.roles.length || !catalog.forms.length || !Object.keys(machine.initial).length) bad('INVALID_CATALOG', 'Catalog needs roles, forms and initial positions');
  const roles = new Set(catalog.roles.map(r => r.id));
  const forms = new Map(catalog.forms.map(f => [f.id, f]));
  const fields = new Map(catalog.fields.map(f => [f.path, f]));
  const envelopes = new Map(catalog.envelopes.map(e => [e.id, e]));
  const outcomes = new Map(catalog.outcomes.map(o => [o.id, o]));
  const bindings = new Map(catalog.bindings.map(b => [b.rule_id, b]));
  const states = new Set(Object.keys(machine.waiting));
  const flows = Object.keys(machine.initial);
  for (const s of Object.values(machine.initial)) states.add(s);
  for (const row of machine.rules) {
    for (const [key, value] of Object.entries(row.when)) {
      if (!predicateKeys.includes(key) || (key === 'ack' ? value !== 'true' && value !== 'not-true'
        : key === 'content_type' || key === 'role' ? !nonempty(value)
        : !Array.isArray(value) || value.length === 0 || value.some(v => !nonempty(v)))) {
        bad('INVALID_PREDICATE', `Unsupported predicate ${key} in ${row.id}`, { rule_id: row.id });
      }
    }
    if (Array.isArray(row.when.status)) row.when.status.forEach(s => states.add(s));
    if (row.to !== undefined) states.add(row.to);
    for (const f of Array.isArray(row.when.flow) ? row.when.flow : []) if (!flows.includes(f)) bad('INVALID_CATALOG', `Rule ${row.id} references unknown flow ${f}`, { rule_id: row.id });
    const binding = bindings.get(row.id);
    if (!binding) { bad('INVALID_BINDING', `Rule ${row.id} has no explicit normal/diagnostic binding`, { rule_id: row.id }); continue; }
    if (binding.kind === 'diagnostic' ? binding.forms.length > 0 || row.authors.length > 0 : binding.forms.length === 0) {
      bad('INVALID_BINDING', `Invalid normal/diagnostic binding ${row.id}`, { rule_id: row.id });
    }
    if (binding.forms.every(id => forms.has(id))) {
      if (canonical(authorsForBinding(catalog, row.id)) !== canonical(row.authors)) bad('AUTHOR_MISMATCH', `Authors of ${row.id} differ from its catalog forms`, { rule_id: row.id });
      const sets = binding.forms.flatMap(id => { const f = forms.get(id)!; return f.outcome_set ? [outcomes.get(f.outcome_set)] : []; }).filter(s => s !== undefined);
      if (binding.kind === 'normal') for (const key of ['verdict', 'decision'] as const) for (const value of Array.isArray(row.when[key]) ? row.when[key] : []) {
        if (!sets.some(s => s.field === key && s.outcomes.some(o => o.value === value))) bad('UNKNOWN_OUTCOME', `Rule ${row.id} uses undefined outcome ${value}`, { rule_id: row.id, outcome: value });
      }
    }
  }
  for (const s of states) if (!nonempty(machine.waiting[s])) bad('INVALID_CATALOG', `State ${s} has no waiting route`);
  for (const field of catalog.fields) if (!nonempty(field.shape) || !nonempty(field.meaning)) bad('UNKNOWN_FIELD', `Field ${field.path} has no shape or meaning`);
  for (const set of catalog.outcomes) {
    unique(set.outcomes.map(o => o.value), `outcomes ${set.id}`);
    if (!payloadKeys.includes(set.field) || !fields.has(`payload.${set.field}`) || !set.outcomes.length) bad('UNKNOWN_OUTCOME', `Invalid outcome set ${set.id}`);
    for (const outcome of set.outcomes) {
      if (outcome.effect === 'return' && !outcome.response?.families.length) bad('MISSING_RESPONSE_FORM', `Return outcome ${outcome.value} has no response policy`, { outcome: outcome.value });
      for (const family of outcome.response?.families ?? []) {
        if (!catalog.forms.some(f => f.phase === 'response' && f.family === family)) bad('MISSING_RESPONSE_FORM', `Outcome ${outcome.value} references missing response family ${family}`, { outcome: outcome.value });
      }
    }
  }
  for (const form of catalog.forms) {
    const detail = { form_id: form.id };
    if (!form.authors.length) bad('UNKNOWN_ROLE', `Form ${form.id} has no author`, detail);
    unique(form.authors, `authors ${form.id}`);
    for (const role of form.authors) if (!roles.has(role)) bad('UNKNOWN_ROLE', `Form ${form.id} references unknown role ${role}`, detail);
    const envelope = envelopes.get(form.envelope);
    if (!envelope || !nonempty(envelope.content_type) || !catalog.body_templates.includes(form.body_template)) bad('MISSING_TEMPLATE', `Form ${form.id} has a dangling envelope/body template`, detail);
    for (const key of Object.keys(envelope?.constants ?? {})) if (!payloadKeys.includes(key) || !fields.has(`payload.${key}`)) bad('UNKNOWN_FIELD', `Unknown template field ${key}`, detail);
    if (!nonempty(form.intent) || !nonempty(form.family) || !form.reference || !nonempty(form.reference.target)) bad('INVALID_CATALOG', `Form ${form.id} lacks intent, family or reference policy`, detail);
    for (const path of form.fields) if (!fields.has(path)) bad('UNKNOWN_FIELD', `Form ${form.id} references unknown field ${path}`, detail);
    for (const field of catalog.fields) if (field.required === 'always' && !form.fields.includes(field.path)) bad('UNKNOWN_FIELD', `Form ${form.id} omits common input ${field.path}`, detail);
    if (form.reference?.required && !form.fields.includes('payload.ref_version')) bad('UNKNOWN_FIELD', `Form ${form.id} lacks its required reference input`, detail);
    const set = form.outcome_set ? outcomes.get(form.outcome_set) : undefined;
    if (form.outcome_set && !set) bad('UNKNOWN_OUTCOME', `Form ${form.id} references unknown outcome set`, detail);
    if (set && !form.fields.includes(`payload.${set.field}`)) bad('UNKNOWN_FIELD', `Form ${form.id} lacks its outcome input`, detail);
    for (const value of form.outcome_values ?? []) if (!set?.outcomes.some(o => o.value === value)) bad('UNKNOWN_OUTCOME', `Form ${form.id} uses undefined outcome ${value}`, { ...detail, outcome: value });
    if (!catalog.bindings.some(b => b.kind === 'normal' && b.forms.includes(form.id))) bad('INVALID_BINDING', `Form ${form.id} has no normal rule binding`, detail);
  }
  for (const b of catalog.bindings) {
    if (!machine.rules.some(r => r.id === b.rule_id)) bad('INVALID_BINDING', `Binding ${b.rule_id} has no rule`, { rule_id: b.rule_id });
    for (const id of b.forms) if (!forms.has(id)) bad('INVALID_BINDING', `Binding ${b.rule_id} references missing form ${id}`, { rule_id: b.rule_id });
    unique(b.forms, `bound forms ${b.rule_id}`);
  }
  const visit = (id: string, path: Set<string>, done: Set<string>) => {
    if (path.has(id)) { bad('DEPENDENCY_CYCLE', `Response dependency cycle at ${id}`, { form_id: id }); return; }
    if (done.has(id)) return;
    path.add(id);
    for (const dep of catalog.dependencies.filter(d => d.form === id)) visit(dep.requires, path, done);
    path.delete(id); done.add(id);
  };
  for (const d of catalog.dependencies) if (!forms.has(d.form) || !forms.has(d.requires)) bad('MISSING_RESPONSE_FORM', `Dangling response dependency ${d.form} -> ${d.requires}`);
  const done = new Set<string>();
  for (const f of catalog.forms) visit(f.id, new Set(), done);
  const catalog_version = createHash('sha256').update(canonical({ machine, catalog })).digest('hex');
  const reachable: Record<string, string[]> = {};
  const result = (): CompiledCatalog => freeze({ catalog_version, catalog, machine, diagnostics, reachable,
    quality: diagnostics.some(d => d.severity === 'structure') ? 'unavailable' : diagnostics.length ? 'partial' : 'complete' });
  if (diagnostics.length) return result();

  const candidates: Candidate[] = catalog.forms.flatMap(form => {
    const envelope = envelopes.get(form.envelope)!;
    const set = form.outcome_set ? outcomes.get(form.outcome_set)! : undefined;
    const selected = set ? set.outcomes.filter(o => !form.outcome_values || form.outcome_values.includes(o.value)) : [undefined];
    return form.authors.flatMap(role => selected.map(outcome => ({ form, ...(outcome ? { outcome } : {}), record: {
      role, content_type: envelope.content_type,
      payload: { ...envelope.constants, ...(outcome && set ? { [set.field]: outcome.value } : {}) },
    } })));
  });
  for (const binding of catalog.bindings.filter(b => b.kind === 'normal')) {
    const row = machine.rules.find(r => r.id === binding.rule_id)!;
    for (const id of binding.forms) {
      const compatible = candidates.filter(c => c.form.id === id).some(c =>
        (row.when.flow ?? flows).some(flow => (row.when.status ?? [...states]).some(status =>
          matchFoldRuleIn([row], status, c.record, flow) !== undefined)));
      if (!compatible) bad('INVALID_BINDING', `Form ${id} cannot satisfy bound rule ${row.id}`, { rule_id: row.id, form_id: id });
    }
  }
  if (diagnostics.length) return result();
  const normal = (row: CatalogRule | undefined, candidate: Candidate): row is CatalogRule => row !== undefined &&
    bindings.get(row.id)?.kind === 'normal' && bindings.get(row.id)!.forms.includes(candidate.form.id) && row.authors.includes(candidate.record.role);
  const edges = new Map<string, { candidate: Candidate; row: CatalogRule }[]>();
  for (const flow of flows) for (const status of states) {
    const list = candidates.flatMap(candidate => {
      const row = matchFoldRuleIn(machine.rules, status, candidate.record, flow);
      return normal(row, candidate) ? [{ candidate, row }] : [];
    });
    edges.set(canonical([flow, status]), list);
  }
  function closure(flow: string, start: string): Set<string> {
    const seen = new Set([start]);
    for (const status of seen) for (const { row } of edges.get(canonical([flow, status])) ?? []) seen.add(row.to ?? status);
    return seen;
  }
  for (const flow of flows) reachable[flow] = [...closure(flow, machine.initial[flow]!)];
  for (const status of states) if (!Object.values(reachable).some(ss => ss.includes(status))) report('semantic', 'UNREACHABLE_STATE', `No normal entry reaches state ${status}`, { status });
  for (const row of machine.rules) {
    if (bindings.get(row.id)?.kind !== 'normal') continue;
    for (const flow of row.when.flow ?? flows) {
      // Only explicitly declared source positions are obligations. Wildcard
      // rows do not require the Cartesian product to be reachable.
      for (const status of row.when.status ?? []) {
        if (!reachable[flow]!.includes(status)) report('semantic', 'UNREACHABLE_RULE_POSITION', `Rule ${row.id} declares unreachable position ${flow}/${status}`, { rule_id: row.id, flow, status });
        else if (!(edges.get(canonical([flow, status])) ?? []).some(e => e.row.id === row.id)) {
          report('semantic', 'UNREACHABLE_RULE_POSITION', `Rule ${row.id} has no normal first-match form at declared position ${flow}/${status}`, { rule_id: row.id, flow, status });
        }
      }
      const possible = [...states].some(status => (edges.get(canonical([flow, status])) ?? []).some(e => e.row.id === row.id));
      if (!possible && !(row.when.status?.length)) report('semantic', 'UNREACHABLE_RULE_POSITION', `Rule ${row.id} has no normal form at any position in ${flow}`, { rule_id: row.id, flow });
    }
  }

  for (const flow of flows) for (const status of reachable[flow]!) {
    // Locate declared outcome positions without assuming that even one outcome
    // survives first-match. A diagnostic can intercept the entire form.
    const active = candidates.filter(c => c.outcome && machine.rules.some(row => {
      const binding = bindings.get(row.id)!;
      if (binding.kind !== 'normal' || !binding.forms.includes(c.form.id)) return false;
      const field = outcomes.get(c.form.outcome_set!)!.field;
      const { [field]: _selection, ...when } = row.when;
      return matchFoldRuleIn([{ ...row, when }], status, c.record, flow) !== undefined;
    }));
    for (const candidate of active) {
      const row = matchFoldRuleIn(machine.rules, status, candidate.record, flow);
      const next = row?.to ?? status;
      const route = catalog.roles.find(r => r.waiting_for === machine.waiting[next]);
      const future = closure(flow, next);
      const required = candidate.outcome!.response;
      const successors = [...future].flatMap(s => edges.get(canonical([flow, s])) ?? []);
      const canRespond = required ? route && successors.some(e => e.candidate.form.phase === 'response' &&
        required.families.includes(e.candidate.form.family) && e.candidate.record.role === route.id) :
        candidate.outcome!.effect === 'end' || (route && successors.some(e =>
          ['initial', 'response', 'evaluation', 'decision'].includes(e.candidate.form.phase) && e.candidate.record.role === route.id));
      const reviewedFamilies = required?.followup === 'delivery-family' ? [...new Set(reachable[flow]!.flatMap(source =>
        (edges.get(canonical([flow, source])) ?? []).filter(e => bindings.get(e.row.id)!.lifecycle.includes('delivery') &&
          (e.row.to ?? source) === status).map(e => e.candidate.form.family)))] : [];
      const canFollowup = reviewedFamilies.every(family => required!.families.includes(family) ||
        successors.some(e => e.candidate.form.phase === 'response' && e.candidate.form.family === family));
      if (!normal(row, candidate) || !canRespond || !canFollowup) {
        report('semantic', 'OUTCOME_ROUTE_GAP', `Outcome ${candidate.outcome!.value} of ${candidate.form.id} has no normal ${required ? 'response' : 'successor'} route at ${flow}/${status}`, {
          form_id: candidate.form.id, flow, status, outcome: candidate.outcome!.value,
          ...(row ? { actual: { rule_id: row.id, next_status: next, waiting_for: machine.waiting[next] ?? null,
            warning: row.warning ?? null, review_gate: row.reviewGate ?? false, retain_warnings: row.retainWarnings ?? 'all' } } : {}),
        });
      }
    }
  }
  // Complete finite equivalence classes for raw predicates. The complement
  // includes absent/non-string values; only ack distinguishes true from rest.
  const values = (key: 'content_type' | 'role' | 'verdict' | 'decision'): (string | null)[] => {
    const set = new Set<string>();
    for (const row of machine.rules) {
      const v = row.when[key];
      if (typeof v === 'string') set.add(v); else v?.forEach(x => set.add(x));
    }
    if (key === 'role') catalog.roles.forEach(r => set.add(r.id));
    return [...set, null];
  };
  const matched = new Set<string>();
  for (const flow of flows) for (const status of states) for (const role of values('role'))
    for (const content_type of values('content_type')) for (const ack of [true, false])
      for (const verdict of values('verdict')) for (const decision of values('decision')) {
        const row = matchFoldRuleIn(machine.rules, status, { role, content_type, payload: { ack, verdict, decision } }, flow);
        if (row) matched.add(row.id);
      }
  for (const row of machine.rules) if (!matched.has(row.id)) report('semantic', 'SHADOWED_RULE', `No predicate class first-matches rule ${row.id}`, { rule_id: row.id });
  return result();
}
