/** Host facts projected from the complete ordered machine, without task data or I/O. */
import { matchFoldRuleIn } from '../protocol/catalog-rule.js';
import type { CatalogRule } from '../protocol/record-catalog.js';
import type { RecordCatalog } from '../protocol/record-catalog.js';

export interface HostMachine {
  readonly rules: readonly CatalogRule[];
  readonly initial: Readonly<Record<string, string>>;
  readonly waiting: Readonly<Record<string, string>>;
}
export interface HostVocabulary {
  flows: Record<string, string>;
  states: Record<string, string>;
  roles: Record<string, { label: string; kind: 'worker' | 'person' }>;
  routes: Record<string, { label: string; role?: string }>;
  content_type: Record<string, string>;
  verdict: Record<string, string>;
  decision: Record<string, string>;
  warnings: Record<string, string>;
}
const fields = ['flow', 'status', 'role', 'content_type', 'ack', 'verdict', 'decision'] as const;
type Field = typeof fields[number];
type Atom = string | boolean | null;
type Cube = Atom[][];
export type HostCondition = Partial<Record<Field, { in?: Atom[]; not_in?: Atom[] }>>;
export interface HostOption {
  rule_id: string;
  author_allowed: boolean;
  when_any: HostCondition[];
  effect: { next_status: string; warning: string | null; retain_warnings: string; review_gate: boolean };
}
export interface HostProtocol {
  machine: HostMachine;
  attention: Readonly<Record<string, string>>;
  roles: string[];
  flows: { flow: string; initial: string; first: string; reachable: string[]; participants: string[] }[];
  states: { status: string; waiting: string; attention: string; options: HostOption[] }[];
}

function validate(machine: HostMachine, attention: Readonly<Record<string, string>>): void {
  const ids = new Set<string>();
  const states = Object.keys(machine.waiting);
  if (!Object.keys(machine.initial).length || !states.length) throw Error('Missing machine initial positions or routes');
  for (const state of Object.values(machine.initial)) if (!states.includes(state)) throw Error(`Missing route: ${state}`);
  for (const state of states) if (!machine.waiting[state] || !attention[state]) throw Error(`Missing route: ${state}`);
  for (const row of machine.rules) {
    if (!row.id || ids.has(row.id) || !Array.isArray(row.authors)) throw Error(`Invalid rule metadata: ${row.id}`);
    ids.add(row.id);
    for (const key of Object.keys(row)) if (!['id', 'authors', 'when', 'to', 'warning', 'retainWarnings', 'reviewGate'].includes(key)) throw Error(`Unsupported fold effect: ${key}`);
    if (row.to !== undefined && !states.includes(row.to)) throw Error(`Missing route: ${row.to}`);
    if (row.retainWarnings !== undefined && !['all', 'none', 'review-gate', 'other'].includes(row.retainWarnings)) throw Error(`Unsupported warning retention: ${row.retainWarnings}`);
    if (row.reviewGate !== undefined && typeof row.reviewGate !== 'boolean') throw Error('Unsupported warning protection');
    for (const [key, value] of Object.entries(row.when)) {
      if (!fields.includes(key as Field)) throw Error(`Unsupported fold predicate: ${key}`);
      if (key === 'ack' ? !['true', 'not-true'].includes(value as string)
        : ['content_type', 'role'].includes(key) ? typeof value !== 'string'
        : !Array.isArray(value) || value.some(v => typeof v !== 'string')) throw Error(`Unsupported fold predicate value: ${key}`);
    }
    for (const flow of row.when.flow ?? []) if (!(flow in machine.initial)) throw Error(`Missing initial value: ${flow}`);
    for (const state of row.when.status ?? []) if (!states.includes(state)) throw Error(`Missing route: ${state}`);
  }
}
function domains(machine: HostMachine): Cube {
  return fields.map(field => {
    if (field === 'flow') return Object.keys(machine.initial);
    if (field === 'status') return Object.keys(machine.waiting);
    if (field === 'ack') return [true, false];
    const values = new Set<string>();
    if (field === 'role') {
      machine.rules.forEach(row => row.authors.forEach(role => values.add(role)));
      // Agent routes are a protocol encoding, not a role-name inventory.
      Object.values(machine.waiting).filter(route => route.startsWith('agent:')).forEach(route => values.add(route.slice(6)));
    }
    for (const { when } of machine.rules) {
      const value = when[field];
      if (typeof value === 'string') values.add(value);
      else value?.forEach(v => values.add(v));
    }
    return [...values, null]; // null represents every unmentioned string, non-string and missing value.
  });
}
function merge(cubes: Cube[], domain: Cube): Cube[] {
  let changed;
  do {
    changed = false;
    for (let d = 0; d < fields.length; d++) {
      const groups = new Map<string, Cube>();
      for (const cube of cubes) {
        const key = JSON.stringify(cube.map((values, i) => i === d ? [] : values));
        const existing = groups.get(key);
        if (existing) { existing[d] = domain[d]!.filter(v => existing[d]!.includes(v) || cube[d]!.includes(v)); changed = true; }
        else groups.set(key, cube.map(values => [...values]));
      }
      cubes = [...groups.values()];
    }
  } while (changed);
  return cubes;
}
function conditions(cubes: Cube[], domain: Cube): HostCondition[] {
  return merge(cubes, domain).map(cube => Object.fromEntries(fields.flatMap((field, i) => {
    const values = cube[i]!;
    if (values.length === domain[i]!.length) return [];
    return [[field, values.includes(null) ? { not_in: domain[i]!.filter(v => !values.includes(v)) } : { in: values }]];
  })));
}

/** Every equivalence class is matched before authorship is considered. */
export function projectHostProtocol(machine: HostMachine, attention: Readonly<Record<string, string>>): HostProtocol {
  validate(machine, attention);
  const domain = domains(machine);
  const roles = domain[2]!.filter((v): v is string => typeof v === 'string');
  const states = Object.entries(machine.waiting).map(([status, waiting]) => ({ status, waiting, attention: attention[status]!, options: [] as HostOption[] }));
  for (const state of states) {
    const groups = new Map<string, { row: CatalogRule; allowed: boolean; cubes: Cube[] }>();
    for (const flow of domain[0]!) for (const role of domain[2]!) for (const content_type of domain[3]!)
      for (const ack of domain[4]!) for (const verdict of domain[5]!) for (const decision of domain[6]!) {
        const row = matchFoldRuleIn(machine.rules, state.status,
          { role, content_type, payload: { ack, verdict, decision } }, flow as string);
        if (!row) throw Error('Fold machine has no matching rule');
        const allowed = row.authors.some(author => author === role);
        const key = JSON.stringify([row.id, allowed]);
        const group = groups.get(key) ?? { row, allowed, cubes: [] };
        group.cubes.push([[flow], [state.status], [role], [content_type], [ack], [verdict], [decision]]);
        groups.set(key, group);
      }
    for (const row of machine.rules) for (const group of [...groups.values()].filter(g => g.row === row)) {
      state.options.push({ rule_id: row.id, author_allowed: group.allowed, when_any: conditions(group.cubes, domain),
        effect: { next_status: row.to ?? state.status, warning: row.warning ?? null,
          retain_warnings: row.retainWarnings ?? 'all', review_gate: row.reviewGate ?? false } });
    }
  }
  const flows = Object.entries(machine.initial).map(([flow, initial]) => {
    const reachable = new Set([initial]);
    let size;
    do {
      size = reachable.size;
      for (const state of states) if (reachable.has(state.status)) for (const option of state.options) {
        if (option.author_allowed && !option.effect.warning && option.when_any.some(c => accepts(c.flow, flow))) reachable.add(option.effect.next_status);
      }
    } while (reachable.size !== size);
    const participants = roles.filter(role => [...reachable].some(status => machine.waiting[status] === `agent:${role}`));
    return { flow, initial, first: machine.waiting[initial]!, reachable: [...reachable], participants };
  });
  return { machine, attention, roles, states, flows };
}
function accepts(condition: HostCondition[Field] | undefined, value: Atom): boolean {
  return !condition || (condition.in ? condition.in.includes(value) : !condition.not_in!.includes(value));
}
/** Also used by exhaustive equivalence tests; no role normalization. */
export function matchesHostCondition(condition: HostCondition, values: Record<Field, Atom>): boolean {
  return fields.every(field => accepts(condition[field], values[field]));
}
function lookup<T>(map: Record<string, T>, key: string, kind: string): T {
  const value = Object.hasOwn(map, key) ? map[key] : undefined;
  if (value === undefined) throw Error(`Missing ${kind} vocabulary: ${key}`);
  return value;
}
const retentionText: Record<string, string> = {
  all: '保留此前全部警告', none: '清除此前全部警告',
  'review-gate': '只保留此前受保护的表外评审警告', other: '清除此前受保护的表外评审警告，保留其余警告',
};
export function renderHostProtocol(view: HostProtocol, vocabulary: HostVocabulary, catalog: RecordCatalog): string {
  const v = vocabulary;
  const term = (map: Record<string, string>, key: string, kind: string) => `${lookup(map, key, kind)}（${key}）`;
  const flowText = (key: string) => term(v.flows, key, 'flow');
  const stateText = (key: string) => term(v.states, key, 'state');
  const roleText = (key: string) => `${lookup(v.roles, key, 'role').label}（${key}）`;
  const routeText = (key: string) => lookup(v.routes, key, 'route').label;
  // Validate even names appearing only in shadowed or unreachable rules.
  view.flows.forEach(f => flowText(f.flow)); view.states.forEach(s => { stateText(s.status); routeText(s.waiting); routeText(s.attention); });
  view.roles.forEach(role => roleText(role));
  const names = (field: Field, value: Atom): string => {
    if (field === 'ack') return value === true ? '布尔 true' : '非布尔 true（含 false、缺失和其他值）';
    if (value === null) return '其余值（含缺失与非字符串）';
    if (typeof value !== 'string') throw Error(`Unsupported string predicate: ${field}`);
    if (field === 'flow') return flowText(value);
    if (field === 'status') return stateText(value);
    if (field === 'role') return roleText(value);
    return term(v[field], value, field);
  };
  const conditionText = (condition: HostCondition, omit: Field[] = []) => {
    const clauses = fields.filter(field => condition[field] && !omit.includes(field)).map(field => {
      const c = condition[field]!;
      const values = (c.in ?? c.not_in!).map(value => names(field, value)).join('或');
      const selected = c.in ? values : `除${values}以外`;
      if (field === 'flow') return `${selected}中`;
      if (field === 'status') return `${selected}时`;
      if (field === 'role') return `由${selected}`;
      if (field === 'ack') return `ack 为${selected}`;
      if (field === 'verdict') return `评审结论为${selected}`;
      return selected;
    });
    return clauses.join('，') || '任何记录';
  };
  const effectText = (effect: HostOption['effect'], source?: string) => {
    const destination = effect.next_status === source ? '状态保持' : `进入${stateText(effect.next_status)}`;
    return `${destination}；${retentionText[effect.retain_warnings]}${effect.warning ? `；新增${term(v.warnings, effect.warning, 'warning')}${effect.review_gate ? '，该警告受保护' : ''}` : ''}`;
  };
  const lines = [
    '## 机器生成的 Host 协议', '',
    '本节只列任务流程。首接与阵容来自全部正常可达路径（含打回回路），不表示每个角色必然上场。等待对象不授予操作权限，也不保证立即启动。', '',
    '### 流程首接与可能角色', '',
    ...view.flows.map(f => `- ${flowText(f.flow)}从${stateText(f.initial)}开始，先由${routeText(f.first)}接手；正常路径可能轮到${f.participants.map(roleText).join('、') || '无工人角色'}。`), '',
    '### 当前状态与等待对象', '',
    '| 当前状态 | 无异常时等待 | 有异常时等待 |', '|---|---|---|',
    ...view.states.map(s => `| ${stateText(s.status)} | ${routeText(s.waiting)} | ${routeText(s.attention)} |`), '',
    ...withdrawalText(),
    '### 人的动作、条件与警告', '',
    '以下只列符合人的作者分工且无规则诊断的决定与确认说明；其他组合仍按完整有序规则折叠。ack 仅以布尔 true 为确认。', '',
    '| 人的动作与适用条件 | 效果 |', '|---|---|',
  ];
  // Lifecycle and intent locate the declaration; the effective predicate cubes
  // supply all conditions (not the envelope's illustrative ack=false value).
  function withdrawalText(): string[] {
    const bindings = catalog.bindings.filter(b => b.lifecycle.includes('withdrawal'));
    if (!bindings.length) {
      if (catalog.forms.some(form => form.intent === 'withdraw')) throw Error('Missing withdrawal lifecycle declaration');
      return [];
    }
    const domain = domains(view.machine);
    const groups = new Map<string, { label: string; effect: HostOption['effect']; same: boolean; reachable: boolean; cubes: Cube[] }>();
    for (const binding of bindings) {
      if (!view.machine.rules.some(row => row.id === binding.rule_id)) throw Error(`Missing withdrawal rule: ${binding.rule_id}`);
      const forms = binding.forms.map(id => {
        const form = catalog.forms.find(f => f.id === id);
        if (!form) throw Error(`Missing withdrawal form: ${id}`);
        return form;
      }).filter(form => form.intent === 'withdraw');
      if (!forms.length) throw Error('Missing withdrawal intent declaration');
      for (const form of forms) {
        const envelope = catalog.envelopes.find(e => e.id === form.envelope);
        if (!envelope || !form.authors.length) throw Error(`Missing withdrawal envelope or authors: ${form.id}`);
        form.authors.forEach(role => roleText(role));
        for (const state of view.states) for (const option of state.options) {
          if (option.rule_id !== binding.rule_id || !option.author_allowed) continue;
          for (const c of option.when_any) for (const flow of view.flows) {
            if (!accepts(c.flow, flow.flow)) continue;
            const cube = domain.map((values, i) => values.filter(value => accepts(c[fields[i]!], value)
              && (fields[i] !== 'flow' || value === flow.flow)
              && (fields[i] !== 'role' || typeof value === 'string' && form.authors.includes(value))
              && (fields[i] !== 'content_type' || value === envelope.content_type)));
            if (cube.some(values => !values.length)) continue;
            const reachable = flow.reachable.includes(state.status), same = option.effect.next_status === state.status;
            const key = JSON.stringify([form.id, option.effect, same, reachable]);
            const group = groups.get(key) ?? { label: form.label, effect: option.effect, same, reachable, cubes: [] };
            group.cubes.push(cube); groups.set(key, group);
          }
        }
      }
    }
    return [...groups.values()].flatMap(group => conditions(group.cubes, domain).map(c =>
      `${group.label}：${conditionText(c)} → ${effectText(group.effect, group.same ? group.effect.next_status : undefined)}。${group.reachable ? '此处为正常可达范围。' : '正常路径不到该状态；同状态输入仍按此规则折叠。'}`)).concat('');
  }
  // Coalesce effective human options across states, preserving flow/status pairs.
  // A self-loop has the same meaning in every state and can be merged as such.
  const domain = domains(view.machine);
  const groups = new Map<string, { effect: HostOption['effect']; same: boolean; cubes: Cube[] }>();
  for (const state of view.states) for (const option of state.options) if (option.author_allowed && !option.effect.warning) {
    for (const c of option.when_any) {
      if (!c.decision?.in && !c.ack?.in?.includes(true)) continue;
      const people = view.roles.filter(role => lookup(v.roles, role, 'role').kind === 'person' && accepts(c.role, role));
      if (!people.length) continue;
      const same = view.machine.rules.find(row => row.id === option.rule_id)!.to === undefined;
      const key = JSON.stringify({ ...option.effect, next_status: same ? null : option.effect.next_status });
      const group = groups.get(key) ?? { effect: option.effect, same, cubes: [] };
      group.cubes.push(fields.map((field, i) => field === 'role' ? people : domain[i]!.filter(value => accepts(c[field], value))));
      groups.set(key, group);
    }
  }
  let actions = 0;
  for (const { effect, same, cubes } of groups.values()) {
    for (const c of conditions(cubes, domain)) {
      lines.push(`| ${conditionText(c)} | ${effectText(effect, same ? effect.next_status : undefined)}。 |`);
      actions++;
    }
  }
  if (!actions) lines.push('| 无适用的人的动作 | 无 |');
  lines.push('', '警告保留只作用于此前记录；本条及之后的版本异常和正文诊断仍可新增警告。',
    '基本输入合法的表外记录仍落盘，并叠加 needs_attention；状态效果按现行有序规则计算。接受写入不授予操作权限。', '');
  return lines.join('\n');
}
