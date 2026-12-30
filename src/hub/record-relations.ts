import type { WorkflowSnapshot, WorkflowNode, LegacyAcceptedNode } from '../protocol/workflow.js';
import { workflowOf } from './workflow-catalog-context.js';
import { WORKFLOW_KINDS, WORKFLOW_DELIVERIES } from '../protocol/workflow.js';
/** Incremental collaboration projection, separate from the frozen fold cursor. */
import type { CatalogForm, CatalogOutcome, CatalogRule, CompiledCatalog } from '../protocol/record-catalog.js';
import type {
  GuidanceDiagnostic, GuidanceEffect, ResponseObligation, RouteEvidence, UnresolvedReturn,
} from '../protocol/publication-guidance.js';
import { matchFoldRuleIn } from './fold-rules.js';
export interface RelationRecord {
  version: number;
  role: string;
  content_type: string;
  payload: Readonly<Record<string, unknown>>;
}

export interface DeliveryRelation {
  version: number;
  position?: string;
  role: string;
  family: string;
  form_id: string;
  withdrawn: boolean;
  review_versions: number[];
}

export interface RelationsCursor {
  flow: string;
  status: string;
  basis_version: number;
  position_source_version?: number;
  /** The actual entry edge, independent of content-type names and pending refs. */
  work_entry?: {
    kind: 'forward' | 'return' | 'unknown';
    source_version?: number;
  };
  ended: boolean;
  sources: Record<number, {
    count: number;
    record: RelationRecord;
    duplicates?: RelationRecord[];
  }>;
  deliveries: DeliveryRelation[];
  /** Actual position-entry chain; absent after invalid/ambiguous transitions. */
  chain?: {
    delivery: number;
    predecessor: number;
    position: string;
  } | undefined;
  reviews?: {
    version: number;
    position: string;
    subject: number;
    delivery: number;
    read_reviews: readonly string[];
  }[];
  obligations: ResponseObligation[];
  unresolved_returns: UnresolvedReturn[];
  diagnostics: GuidanceDiagnostic[];
}

export interface ReturnTargetInput {
  compiled: CompiledCatalog;
  source: RelationRecord;
  matched?: CatalogRule | undefined;
  before: string;
  after: string;
  normal: boolean;
  forms: readonly CatalogForm[];
  outcome?: CatalogOutcome | undefined;
  delivery?: DeliveryRelation | undefined;
  withdrawal: boolean;
}

export type ReturnTargetResult = {
  kind: 'not_applicable';
} | {
  kind: 'unresolved';
  reason: string;
  field_state?: 'absent' | 'invalid' | 'conflict' | 'multiple';
} | {
  kind: 'resolved';
  targets: {
    recipient_role: string;
    response_family: string;
    evidence: RouteEvidence;
    depends_on_direct?: boolean;
  }[];
};
export interface ReturnTargetProvider {
  resolve(input: ReturnTargetInput): ReturnTargetResult;
}

/** The only production source of return recipients. Future record targets can
 * replace this provider; consumers never fall back on their own routing guess. */
export const RuleReturnTargetProvider: ReturnTargetProvider = {
  resolve(input) {
    const { compiled, outcome, withdrawal } = input;
    const workflow = workflowOf(compiled);
    if (workflow && input.matched?.reviewGate) {
      return { kind: 'not_applicable' };
    }
    if (outcome?.effect !== 'return' && !withdrawal) {
      return { kind: 'not_applicable' };
    }
    if (!input.normal) {
      return { kind: 'unresolved', reason: '来源未命中作者有效的正常协作行，不能从诊断人工门推断接收方。' };
    }
    const route = compiled.machine.waiting[input.after];
    const roles = compiled.catalog.roles.filter(role => role.waiting_for === route);
    if (roles.length !== 1) {
      return {
        kind: 'unresolved',
        reason: '正常路由未唯一确定接收角色。',
        field_state: roles.length ? 'multiple' : 'absent'
      };
    }
    const role = roles[0]!;
    const location = workflow?.catalog.positions.find(position =>
      position.flow === workflow!.flow && position.position === input.after);
    let families = outcome?.response?.families ?? input.forms.map(form => form.family);
    if (location?.node.kind === WORKFLOW_KINDS.work) {
      const family = location.node.deliver.includes(WORKFLOW_DELIVERIES.design)
        ? 'proposal'
        : 'implementation';
      families = [family];
    }
    const targets = [...new Set(compiled.catalog.forms.filter(form =>
      form.phase === 'response' && form.authors.includes(role.id) &&
      families.includes(form.family)).map(form => form.family))]
      .map(family => ({
        recipient_role: role.id,
        response_family: family,
        evidence: {
          provider: 'ordered-rule',
          rule_id: input.matched!.id,
          waiting_for: route!,
          explanation: `正常规则 ${input.matched!.id} 的目标路由 ${route} 指向 ${role.label}。`,
        }
      }));
    if (targets.length !== 1) {
      return {
        kind: 'unresolved',
        reason: '接收角色的回应形式族缺失或不唯一。',
        field_state: targets.length ? 'multiple' : 'absent'
      };
    }
    const delivery = input.delivery;
    if (outcome?.response?.followup === 'delivery-family' && delivery &&
      !targets.some(target =>
        target.response_family === delivery.family && target.recipient_role === delivery.role)) {
      if (!compiled.catalog.forms.some(form =>
        form.phase === 'response' && form.family === delivery.family &&
        form.authors.includes(delivery.role))) {
        return { kind: 'unresolved', reason: '受审交付缺少后续回应形式。' };
      }
      return {
        kind: 'resolved',
        targets: [
          ...targets,
          {
            recipient_role: delivery.role,
            response_family: delivery.family,
            depends_on_direct: true,
            evidence: {
              provider: 'delivery-family',
              explanation: `受审 v${delivery.version} 的 ${delivery.family} 交付须在直接回应后重交。`
            }
          }
        ]
      };
    }
    return { kind: 'resolved', targets };
  },
};
export function relationEffect(row: CatalogRule | undefined, status: string): GuidanceEffect {
  return {
    next_status: row?.to ?? status,
    warning: row?.warning ?? null,
    review_gate: row?.reviewGate ?? false,
    retain_warnings: row?.retainWarnings ?? 'all'
  };
}

export function formEnvelope(compiled: CompiledCatalog, form: CatalogForm) {
  return compiled.catalog.envelopes.find(envelope => envelope.id === form.envelope)!;
}

export function formOutcome(
  compiled: CompiledCatalog, form: CatalogForm, record: RelationRecord,
): CatalogOutcome | undefined {
  const set = compiled.catalog.outcomes.find(set => set.id === form.outcome_set);
  return set?.outcomes.find(outcome =>
    outcome.value === record.payload[set.field] &&
    (!form.outcome_values || form.outcome_values.includes(outcome.value)));
}

export function boundForms(
  compiled: CompiledCatalog, row: CatalogRule | undefined, record: RelationRecord,
): CatalogForm[] {
  const workflow = workflowOf(compiled);
  const binding = compiled.catalog.bindings.find(binding => binding.rule_id === row?.id);
  const declaredHumanRoute = workflow && row?.reviewGate &&
    workflow.catalog.actions.some(action =>
      action.flow === workflow!.flow && action.rule_id === row.id && action.role === record.role &&
      action.route !== 'normal' && action.outcome === record.payload.verdict);
  if (!declaredHumanRoute &&
    (binding?.kind !== 'normal' || !row?.authors.includes(record.role))) {
    return [];
  }
  return compiled.catalog.forms.filter(form =>
    (binding?.forms.includes(form.id) ?? false) && form.authors.includes(record.role) &&
    formEnvelope(compiled, form).content_type === record.content_type &&
    Object.entries(formEnvelope(compiled, form).constants).every(([key, value]) =>
      record.payload[key] === value || (value === false && record.payload[key] !== true)) &&
    (!form.outcome_set || formOutcome(compiled, form, record) !== undefined));
}

export function initialRelations(compiled: CompiledCatalog, flow: string): RelationsCursor {
  const workflow = workflowOf(compiled);
  const status = compiled.machine.initial[flow]!;
  const start = workflow?.catalog.positions.find(position =>
    position.flow === flow && position.position === status)?.node;
  return {
    flow,
    status,
    basis_version: 0,
    ended: false,
    sources: {},
    deliveries: [],
    obligations: [],
    unresolved_returns: [],
    diagnostics: [],
    ...(start?.kind === WORKFLOW_KINDS.work
      ? { work_entry: { kind: 'forward' as const } }
      : {})
  };
}

const nonempty = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
export function necessaryInputs(compiled: CompiledCatalog, form: CatalogForm, record: RelationRecord): boolean {
  return form.fields.every(path => {
    // Constructor-only author declarations never become persisted requirements.
    if (!path.startsWith('payload.')) {
      return true;
    }
    const field = compiled.catalog.fields.find(form => form.path === path)!;
    const value = record.payload[path.replace(/^payload\./, '')];
    if (field.required === 'always') {
      return nonempty(value);
    }
    // Conditional code-change evidence cannot be inferred from git or prose.
    if (field.required === 'optional' || field.required === 'code-change') {
      return true;
    }
    if (field.shape === 'earlier-version') {
      return Number.isInteger(value) && (value as number) > 0 &&
        (value as number) < record.version;
    }
    if (field.shape === 'outcome') {
      return formOutcome(compiled, form, record) !== undefined;
    }
    if (field.shape === 'boolean') {
      return typeof value === 'boolean';
    }
    return value !== undefined;
  });
}

export function currentDelivery(cursor: RelationsCursor): DeliveryRelation | undefined {
  const last = cursor.deliveries.at(-1);
  return last && !last.withdrawn ? last : undefined;
}

/** Interpret a frozen work form using its actual entry and real response debt.
 * A response-only envelope can also be a declared forward work delivery. Keep
 * its frozen ID so guidance, intent construction and replay share one form.
 * A rewritten runtime form is a new object, distinct from the frozen catalog
 * form; the frozen form's phase, reference and fields remain unchanged. */
export function workForms(
  compiled: CompiledCatalog,
  cursor: RelationsCursor,
  forms: readonly CatalogForm[],
  position = cursor.status
): CatalogForm[] {
  const workflow = workflowOf(compiled);
  const node = workflow?.catalog.positions.find(candidate =>
    candidate.flow === cursor.flow && candidate.position === position)?.node;
  if (node?.kind !== WORKFLOW_KINDS.work || cursor.work_entry?.kind !== 'forward') {
    return [...forms];
  }
  return forms.map(form => {
    if (form.phase !== 'response' || form.reference.target !== 'return' ||
      cursor.obligations.some(obligation =>
        obligation.recipient_role === node.role && obligation.response_family === form.family &&
        obligation.response_version === undefined)) {
      return form;
    }
    const envelope = formEnvelope(compiled, form);
    if (!node.deliver.some(delivery => delivery === envelope.content_type) ||
      forms.some(candidate => candidate.phase === 'initial' && candidate.envelope === form.envelope)) {
      return form;
    }
    return {
      ...form,
      phase: 'initial',
      intent: 'deliver',
      label: '工作交付',
      reference: { target: 'none', required: false },
      fields: form.fields.filter(field => field !== 'payload.ref_version')
    };
  });
}

function reviewSubject(
  node: WorkflowNode | LegacyAcceptedNode | undefined, chain: RelationsCursor['chain'],
): number | undefined {
  if (node?.kind !== WORKFLOW_KINDS.review || !chain) {
    return undefined;
  }
  return node.review_of === 'previous_review' ? chain.predecessor : chain.delivery;
}

function uniqueReference(cursor: RelationsCursor, record: RelationRecord, value: unknown): number | undefined {
  return Number.isInteger(value) && (value as number) > 0 &&
    (value as number) < record.version && cursor.sources[value as number]?.count === 1
    ? value as number
    : undefined;
}

/** Complete only machine-unique objects. The returned projection is ephemeral;
 * sources and persisted records always retain the author's original payload. */
function completeReference(
  compiled: CompiledCatalog,
  cursor: RelationsCursor,
  record: RelationRecord,
  forms: readonly CatalogForm[],
  evaluating: boolean,
  subject: number | undefined,
): RelationRecord {
  const workflow = workflowOf(compiled);
  let reference = record.payload.ref_version;
  if (evaluating && uniqueReference(cursor, record, subject) !== undefined) {
    reference = subject;
  } else if (!evaluating) {
    const responseForms = forms.filter(form => form.phase === 'response' && form.reference.target === 'return');
    const candidates = cursor.obligations.filter(obligation =>
      obligation.response_version === undefined && obligation.recipient_role === record.role &&
      responseForms.some(form => form.family === obligation.response_family) &&
      obligation.dependencies.every(id => cursor.obligations.some(dependency =>
        dependency.id === id && dependency.response_version !== undefined)));
    // Shared delivery envelopes may still carry a real followup response after forward entry.
    const suppliedRef = uniqueReference(cursor, record, reference);
    if (suppliedRef !== undefined &&
      candidates.filter(obligation => obligation.source_version === suppliedRef).length === 1) {
      return record;
    }
    const entry = cursor.work_entry;
    const source = workflow ? entry?.kind === 'return' ? entry.source_version : undefined
      : candidates.length === 1 ? candidates[0]!.source_version : undefined;
    if (candidates.length === 1 && candidates[0]!.source_version === source &&
      uniqueReference(cursor, record, source) !== undefined) {
      reference = source;
    } else if ((workflow ? entry?.kind === 'forward' : candidates.length === 0) &&
      forms.some(form => form.phase === 'initial' && form.reference.target === 'none')) {
      reference = undefined;
    }
  }
  if (reference === record.payload.ref_version) return record;
  const value = (ref: unknown) => ref === undefined ? 'undefined' : JSON.stringify(ref);
  cursor.diagnostics.push({
    code: 'REFERENCE_COMPLETED', source_version: record.version,
    explanation: `v${record.version} 的引用按唯一工作对象补全：作者值=${value(record.payload.ref_version)}，机器值=${value(reference)}。`,
  });
  return { ...record, payload: { ...record.payload, ref_version: reference } };
}

/** Update the review chain before recording how the destination work was entered. */
function updatePositionEntry(
  compiled: CompiledCatalog,
  workflow: WorkflowSnapshot,
  cursor: RelationsCursor,
  record: RelationRecord,
  before: string,
  row: CatalogRule,
  forms: readonly CatalogForm[],
  normal: boolean,
  reviewed: DeliveryRelation | undefined,
  outcome: CatalogOutcome | undefined
): void {
  const destination = workflow.catalog.positions.find(position =>
    position.flow === cursor.flow && position.position === cursor.status)?.node;
  const entry = normal && necessaryInputs(compiled, forms[0]!, record) &&
    destination?.kind === WORKFLOW_KINDS.review &&
    destination.after.includes(before);
  const delivered = cursor.deliveries.find(delivery => delivery.version === record.version);
  const chainDelivery = delivered ?? reviewed;
  cursor.chain = entry && chainDelivery
    ? {
      delivery: chainDelivery.version,
      predecessor: record.version,
      position: cursor.status
    }
    : undefined;
  if (destination?.kind !== WORKFLOW_KINDS.work) {
    delete cursor.work_entry;
    return;
  }
  const effect = workflow.ruleEffects[row.id]?.find(effect =>
    effect.flow === cursor.flow && effect.position === before);
  const binding = compiled.catalog.bindings.find(binding => binding.rule_id === row.id);
  const advancedReview = reviewed !== undefined && effect?.review !== undefined &&
    outcome?.effect === 'advance';
  let kind: NonNullable<RelationsCursor['work_entry']>['kind'] = 'unknown';
  if (normal && effect?.normal) {
    if (binding!.lifecycle.includes('return')) {
      kind = 'return';
    }
    else if (delivered || advancedReview) {
      kind = 'forward';
    }
  }
  cursor.work_entry = { kind, source_version: record.version };
}

function obligationDisposition(
  cursor: RelationsCursor, obligation: ResponseObligation,
): ResponseObligation['disposition'] {
  if (obligation.response_version !== undefined) {
    return 'responded';
  }
  if (cursor.ended) {
    return 'ended';
  }
  if (cursor.sources[obligation.source_version]?.count !== 1) {
    return 'unroutable';
  }
  const missingDependency = obligation.dependencies.some(id =>
    !cursor.obligations.some(dependency => dependency.id === id && dependency.response_version !== undefined));
  return missingDependency ? 'waiting_dependency' : 'pending';
}

function obligationExplanation(compiled: CompiledCatalog, obligation: ResponseObligation): string {
  const recipient = compiled.catalog.roles.find(role => role.id === obligation.recipient_role)?.label ??
    obligation.recipient_role;
  const response = compiled.catalog.forms.find(form =>
    form.phase === 'response' &&
    form.family === obligation.response_family &&
    form.authors.includes(obligation.recipient_role))?.label ??
    obligation.response_family;
  const source = obligation.source_version;
  if (obligation.response_version !== undefined) {
    return `v${source} 已由 v${obligation.response_version} 结构化回应；是否解决仍待评审或人判断。`;
  }
  if (obligation.disposition === 'ended') {
    return `任务已结束，v${source} 未有结构化回应。`;
  }
  if (obligation.disposition === 'waiting_dependency') {
    return `回应 v${source} 的${response}须先等待前置回应。`;
  }
  if (obligation.disposition === 'unroutable') {
    return `v${source} 关系含糊，需查看原始记录。`;
  }
  return `由${recipient}回应 v${source}，提交${response}，ref_version 填 ${source}。`;
}

export function projectRecordRelations(
  compiled: CompiledCatalog,
  previous: RelationsCursor,
  records: readonly RelationRecord[],
  provider: ReturnTargetProvider = RuleReturnTargetProvider
): RelationsCursor {
  const workflow = workflowOf(compiled);
  // An overlapping batch (e.g. duplicate-version aliases) needs reclassification
  // of previously ambiguous links. Reuse retained facts, never reopen files.
  if (Object.keys(previous.sources).length > 0 &&
    records.some(record => record.version <= previous.basis_version)) {
    const retained = Object.values(previous.sources).flatMap(source => [source.record, ...(source.duplicates ?? [])]);
    const initial = initialRelations(compiled, previous.flow);
    return projectRecordRelations(compiled, initial, [...retained, ...records], provider);
  }
  const cursor = structuredClone(previous);
  const report = (code: string, record: RelationRecord, explanation: string) =>
    cursor.diagnostics.push({
      code, source_version: record.version, explanation
    });
  const sorted = [...records].sort((leftRecord, rightRecord) => leftRecord.version - rightRecord.version);
  // Index the entire batch before resolving links, so aliases never look unique.
  for (const record of sorted) {
    const old = cursor.sources[record.version];
    cursor.sources[record.version] = {
      count: (old?.count ?? 0) + 1,
      record: old?.record ?? structuredClone(record),
      ...(old ? { duplicates: [...(old.duplicates ?? []), structuredClone(record)] } : {})
    };
  }
  for (const sourceRecord of sorted) {
    let record = sourceRecord;
    const before = cursor.status;
    const row = matchFoldRuleIn(compiled.machine.rules, before, record, cursor.flow);
    cursor.status = row?.to ?? before;
    if (cursor.status !== before) {
      cursor.position_source_version = record.version;
    }
    cursor.basis_version = Math.max(cursor.basis_version, record.version);
    const forms = workForms(
      compiled,
      cursor,
      boundForms(compiled, row, record).filter(form => {
        const position = workflow?.catalog.form_positions[form.id];
        return !position || position.flow === cursor.flow && position.position === before;
      }),
      before
    );
    const binding = compiled.catalog.bindings.find(binding => binding.rule_id === row?.id);
    const unique = cursor.sources[record.version]!.count === 1;
    if (!unique) {
      report('DUPLICATE_VERSION', record, `v${record.version} 有重复版本，关系无法唯一定位。`);
    }
    if (!forms.length) {
      report('UNKNOWN_RELATION', record, `v${record.version} 的作者或记录未命中正常协作形式；实际状态效果仍保留。`);
    }
    const normal = forms.length > 0 && unique && !cursor.ended;
    const priorDelivery = currentDelivery(cursor);
    const evaluating = normal && binding!.lifecycle.includes('evaluation');
    const node = workflow?.catalog.positions.find(position =>
      position.flow === cursor.flow && position.position === before)?.node;
    const chain = cursor.chain?.position === before ? cursor.chain : undefined;
    let subject = priorDelivery?.version;
    if (workflow) {
      subject = reviewSubject(node, chain);
    }
    const candidateDelivery = workflow
      ? cursor.deliveries.find(delivery => delivery.version === chain?.delivery && !delivery.withdrawn)
      : priorDelivery;
    if (normal) {
      record = completeReference(compiled, cursor, record, forms, evaluating,
        candidateDelivery && cursor.sources[candidateDelivery.version]?.count === 1 ? subject : undefined);
    }
    const rawRef = record.payload.ref_version;
    const ref = uniqueReference(cursor, record, rawRef);
    const needsRef = forms.length > 0 && forms.every(form => form.reference.required);
    if ((needsRef || rawRef !== undefined) && ref === undefined) {
      report('INVALID_REFERENCE', record, `v${record.version} 缺少唯一、更早且存在的结构化引用，不能据正文推断回应。`);
    }
    let reviewed: DeliveryRelation | undefined;
    if (evaluating && ref === subject) {
      reviewed = candidateDelivery;
    }
    if (evaluating && !reviewed) {
      report('UNKNOWN_DELIVERY', record, `v${record.version} 未明确引用当前有效交付，受审关系未知。`);
    }
    if (reviewed) {
      reviewed.review_versions.push(record.version);
      if (workflow) {
        (cursor.reviews ??= []).push({
          version: record.version,
          position: before,
          subject: ref!,
          delivery: reviewed.version,
          read_reviews: node?.kind === WORKFLOW_KINDS.review ? node.read_reviews ?? [] : []
        });
      }
    }
    const responding = normal
      ? forms.filter(form => form.phase === 'response' && necessaryInputs(compiled, form, record))
      : [];
    let responseMatched = false;
    const responseRefs = record.payload.response_refs;
    const extraRefs = Array.isArray(responseRefs) ? responseRefs : [];
    if (responseRefs !== undefined &&
      (!Array.isArray(responseRefs) ||
        extraRefs.some(value =>
          !Number.isInteger(value) || (value as number) <= 0 ||
          (value as number) >= record.version ||
          cursor.sources[value as number]?.count !== 1))) {
      report('INVALID_REFERENCE', record, `v${record.version} 的补充回应引用须为唯一存在的更早版本数组。`);
    }
    const refs = new Set([
      ...(ref !== undefined ? [ref] : []),
      ...extraRefs.filter((value): value is number =>
        Number.isInteger(value) && (value as number) > 0 &&
        (value as number) < record.version &&
        cursor.sources[value as number]?.count === 1)
    ]);
    if (ref !== undefined && responding.length) {
      for (const source of refs) {
        const eligible = cursor.obligations.filter(obligation =>
          obligation.source_version === source && obligation.response_version === undefined &&
          obligation.recipient_role === record.role &&
          responding.some(form => form.family === obligation.response_family) &&
          obligation.dependencies.every(id =>
            cursor.obligations.some(dependency => dependency.id === id && dependency.response_version !== undefined)));
        if (eligible.length === 1) {
          eligible[0]!.response_version = record.version;
          responseMatched = true;
        } else {
          report('UNMATCHED_RESPONSE', record, `v${record.version} 的引用没有唯一、依赖已满足的同角色回应义务。`);
        }
      }
    } else if (normal && forms.some(form => form.phase === 'response') &&
      !forms.some(form => form.phase === 'initial')) {
      report('INCOMPLETE_RESPONSE', record, `v${record.version} 缺少机器可核验的回应字段，未核销义务。`);
    }
    const outcome = forms.map(form => formOutcome(compiled, form, record)).find(outcome => outcome !== undefined) ??
      compiled.catalog.forms
        .filter(form => formEnvelope(compiled, form).content_type === record.content_type)
        .map(form => formOutcome(compiled, form, record)).find(outcome => outcome !== undefined);
    const withdrawal = binding?.lifecycle.includes('withdrawal') ?? false;
    const target = provider.resolve({
      compiled,
      source: record,
      matched: row,
      before,
      after: cursor.status,
      normal,
      forms,
      outcome,
      delivery: reviewed,
      withdrawal
    });
    if (target.kind === 'unresolved') {
      cursor.unresolved_returns.push({
        source_version: record.version,
        source_kind: record.content_type,
        source_summary: String(record.payload.summary ?? ''),
        source_body: String(record.payload.body ?? ''),
        ...(outcome ? { outcome: outcome.value } : {}),
        ...(target.field_state ? { target_state: target.field_state } : {}),
        disposition: 'unroutable',
        effect: relationEffect(row, before),
        explanation: `v${record.version} 的打回接收方未知：${target.reason}`
      });
      report('UNRESOLVED_RETURN', record, `v${record.version}：${target.reason}`);
    } else if (target.kind === 'resolved') {
      const add = (role: string, family: string, evidence: RouteEvidence, dependencies: string[]) => {
        const id = `return:${record.version}:${role}:${family}`;
        if (!cursor.obligations.some(obligation => obligation.id === id)) {
          cursor.obligations.push({
            id,
            source_version: record.version,
            source_kind: record.content_type,
            source_summary: String(record.payload.summary ?? ''),
            source_body: String(record.payload.body ?? ''),
            recipient_role: role,
            response_family: family,
            dependencies,
            route_evidence: evidence,
            disposition: 'pending',
            explanation: ''
          });
        }
        return id;
      };
      const direct = target.targets.filter(target => !target.depends_on_direct)
        .map(target => add(target.recipient_role, target.response_family, target.evidence, []));
      target.targets.filter(target => target.depends_on_direct)
        .forEach(target => add(target.recipient_role, target.response_family, target.evidence, direct));
    }
    if (normal && withdrawal && priorDelivery) {
      priorDelivery.withdrawn = true;
    }
    if (normal && binding!.lifecycle.includes('delivery')) {
      const form = responseMatched
        ? responding[0]
        : forms.find(form => {
          if (form.phase !== 'initial') {
            return false;
          }
          const forwardForm = compiled.catalog.forms.find(original => original.id === form.id)?.phase === 'response';
          return rawRef === undefined ||
            (forwardForm && ref !== undefined && ref === cursor.work_entry?.source_version);
        });
      if (!form && forms.some(form => form.phase === 'initial') && rawRef !== undefined) {
        report('INVALID_WORK_REFERENCE', record, `v${record.version} 没有引用实际进入当前工作位置的唯一来源。`);
      }
      if (form && necessaryInputs(compiled, form, record)) {
        cursor.deliveries.push({
          version: record.version,
          position: before,
          role: record.role,
          family: form.family,
          form_id: form.id,
          withdrawn: false,
          review_versions: []
        });
      }
    }
    if (workflow && cursor.status !== before) {
      updatePositionEntry(compiled, workflow, cursor, record, before, row!, forms, normal, reviewed, outcome);
    }
    // Even a noncanonical author cannot undo the actual terminal effect. The
    // malformed relationship stays diagnosed; outstanding work becomes audit.
    if (binding?.kind === 'normal' && binding.lifecycle.includes('end')) {
      cursor.ended = true;
    }
  }
  for (const obligation of cursor.obligations) {
    obligation.disposition = obligationDisposition(cursor, obligation);
    obligation.explanation = obligationExplanation(compiled, obligation);
  }
  if (cursor.ended) {
    cursor.unresolved_returns.forEach(item => {
      item.disposition = 'ended';
    });
  }
  return cursor;
}

export function assessmentSubject(compiled: CompiledCatalog, cursor: RelationsCursor): {
  version: number;
} | undefined {
  const workflow = workflowOf(compiled);
  if (!workflow) {
    return currentDelivery(cursor);
  }
  const node = workflow.catalog.positions.find(position =>
    position.flow === cursor.flow && position.position === cursor.status)?.node;
  const chain = cursor.chain;
  if (node?.kind !== WORKFLOW_KINDS.review || chain?.position !== cursor.status) {
    return undefined;
  }
  const version = node.review_of === 'previous_review' ? chain.predecessor : chain.delivery;
  return cursor.sources[version]?.count === 1 ? { version } : undefined;
}
