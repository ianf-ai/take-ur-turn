/** Pure selection over one complete snapshot; no IO, replay or mutable read policy. */
import type { ContextRecord } from '../protocol/types.js';
import { PROJECT_TASK_ID } from '../protocol/types.js';
import type { PublicationGuidance, ResponseObligation } from '../protocol/publication-guidance.js';
import type { WorkflowPosition, WorkflowSnapshot } from '../protocol/workflow.js';
import type {
  ContentRef, PublicationGuidanceView, ReadContextGap, ReadRecordIndex, ReadSnapshot,
  ReadViewQuality, ReadViewResult, RecordRelation, TaskReadSnapshot, TaskTurnView, ProjectTurnView,
} from '../protocol/read-view.js';
import type { DeliveryRelation, RelationsCursor } from './record-relations.js';

export const HIDDEN_REVIEW_SUMMARY = '未展开的评审位置记录，原文可按版本读取';
export interface TaskTurnInput {
  scope: 'task'; snapshot: TaskReadSnapshot; position: string;
  relations: RelationsCursor; publication_guidance: PublicationGuidance;
}
export interface ProjectTurnInput {
  scope: 'project'; snapshot: ReadSnapshot; publication_guidance: PublicationGuidance;
}
type Input = TaskTurnInput | ProjectTurnInput;
type Facts = {
  records: ContextRecord[];
  unique: Map<number, ContextRecord>;
  counts: Map<number, number>;
  selected: Set<number>;
  positions: Map<number, string>;
  reviewSources: Set<number>;
  supplements: Map<number, number>;
  tags: Map<number, RecordRelation[]>;
  gaps: ReadContextGap[];
};
const foldSummary = (summary: string) => summary.replace(/\s+/gu, ' ');
const last = <T>(items: readonly T[], predicate: (item: T) => boolean): T | undefined =>
  [...items].reverse().find(predicate);

function factsOf(records: readonly ContextRecord[]): Facts {
  const sorted = [...records].sort((a, b) => a.version - b.version);
  const counts = new Map<number, number>();
  const unique = new Map<number, ContextRecord>();
  for (const record of sorted) {
    counts.set(record.version, (counts.get(record.version) ?? 0) + 1);
    unique.set(record.version, record);
  }
  for (const [version, count] of counts) if (count !== 1) unique.delete(version);
  return {
    records: sorted, unique, counts, selected: new Set(), positions: new Map(),
    reviewSources: new Set(), supplements: new Map(), tags: new Map(), gaps: [],
  };
}
function gap(f: Facts, code: string, versions: number[] = []): void {
  if (!f.gaps.some(g => g.code === code && g.versions.join() === versions.join())) {
    f.gaps.push({ code, versions });
  }
}
function select(f: Facts, version: number): void {
  if (f.unique.has(version)) f.selected.add(version);
  else gap(f, f.counts.has(version) ? 'AMBIGUOUS_VERSION' : 'MISSING_RECORD', [version]);
}
function tag(f: Facts, version: number, relation: RecordRelation): void {
  const tags = f.tags.get(version) ?? [];
  if (!tags.some(t => JSON.stringify(t) === JSON.stringify(relation))) f.tags.set(version, [...tags, relation]);
}
function earlierRef(f: Facts, record: ContextRecord): ContextRecord | undefined {
  const ref = record.payload.ref_version;
  return Number.isInteger(ref) && ref! < record.version ? f.unique.get(ref!) : undefined;
}
function positions(snapshot: WorkflowSnapshot): readonly WorkflowPosition[] {
  return snapshot.catalog.positions.filter(p => p.flow === snapshot.flow);
}

/** Only typed, same-author supplements inherit position. Late notes follow their target. */
function classify(f: Facts, input: TaskTurnInput): void {
  const { relations, snapshot: { workflow_snapshot: workflow } } = input;
  for (const delivery of relations.deliveries) {
    if (delivery.position && f.unique.has(delivery.version)) f.positions.set(delivery.version, delivery.position);
  }
  for (const review of relations.reviews ?? []) {
    if (f.unique.has(review.version)) f.positions.set(review.version, review.position);
  }
  const reviewRoles = new Set(positions(workflow).flatMap(p => p.node.kind === 'review' ? [p.node.role] : []));
  for (const record of f.records) {
    const ref = earlierRef(f, record);
    const supplement = record.content_type === 'note' && ref && ref.role === record.role &&
      f.unique.has(record.version) && workflow.catalog.forms.some(form => {
      if (!['supplement', 'repair'].includes(form.phase) || !form.authors.includes(record.role)) return false;
      const envelope = workflow.catalog.envelopes.find(e => e.id === form.envelope)!;
      return envelope.content_type === record.content_type && Object.entries(envelope.constants).every(([key, value]) =>
        record.payload[key] === value || (value === false && record.payload[key] !== true));
    });
    if (supplement && ref) {
      f.supplements.set(record.version, ref.version);
      const position = f.positions.get(ref.version);
      if (position) f.positions.set(record.version, position);
    }
    // A shared role is only a conservative hint for unassigned notes. A proven
    // work supplement remains work material even when that role also reviews.
    const location = positions(workflow).find(p => p.position === f.positions.get(record.version));
    if (record.content_type === 'review' || record.content_type === 'note' &&
      (location?.node.kind === 'review' || location?.node.kind !== 'work' &&
        (reviewRoles.has(record.role) || (ref ? f.reviewSources.has(ref.version) : record.payload.ref_version !== undefined)))) {
      f.reviewSources.add(record.version);
    }
  }
}

/** Position comes from the return provider's frozen rule or its actual delivery, never role alone. */
function obligationPosition(input: TaskTurnInput, obligation: ResponseObligation): string | undefined {
  const workflow = input.snapshot.workflow_snapshot;
  const rule = obligation.route_evidence.rule_id;
  if (rule) {
    const destinations = new Set((workflow.ruleEffects[rule] ?? []).filter(e => e.flow === workflow.flow && e.normal)
      .map(e => e.to).filter(to => positions(workflow).some(p => p.position === to &&
        p.node.kind === 'work' && p.node.role === obligation.recipient_role)));
    if (destinations.size === 1) return [...destinations][0];
  }
  if (obligation.route_evidence.provider === 'delivery-family') {
    // Follow-up debt belongs after the prerequisite work response, independently
    // of where the rejected delivery was originally written (e.g. revising).
    const destinations = new Set<string>();
    for (const id of obligation.dependencies) {
      const dependency = input.relations.obligations.find(o => o.id === id);
      const rule = dependency?.route_evidence.rule_id;
      for (const effect of rule ? workflow.ruleEffects[rule] ?? [] : []) {
        if (effect.flow !== workflow.flow || !effect.normal) continue;
        const prerequisite = positions(workflow).find(p => p.position === effect.to)?.node;
        if (prerequisite?.kind !== 'work') continue;
        const destination = positions(workflow).find(p => p.position === prerequisite.next);
        if (destination?.node.kind === 'work' && destination.node.role === obligation.recipient_role &&
          workflow.catalog.forms.some(form => form.family === obligation.response_family &&
            workflow.catalog.form_positions[form.id]?.flow === workflow.flow &&
            workflow.catalog.form_positions[form.id]?.position === destination.position)) {
          destinations.add(destination.position);
        }
      }
    }
    if (destinations.size === 1) return [...destinations][0];
  }
  return undefined;
}

/** Cumulative work ancestors, using frozen edges and actual normal entry facts.
 * Reviews supply relationship evidence here; their contents are never opened. */
function workGroup(input: TaskTurnInput, head: DeliveryRelation): Set<string> {
  const workflow = input.snapshot.workflow_snapshot;
  const locations = positions(workflow);
  const group = new Set(head.position ? [head.position] : []);
  let size: number;
  do {
    size = group.size;
    for (const p of locations) {
      if (p.delivery_sources.some(source => group.has(source))) p.delivery_sources.forEach(source => group.add(source));
    }
    for (const prior of input.relations.deliveries) {
      const node = locations.find(p => p.position === prior.position)?.node;
      if (prior.version < head.version && node?.kind === 'work' && group.has(node.next)) group.add(prior.position!);
    }
    for (const review of input.relations.reviews ?? []) {
      if (review.version >= head.version) continue;
      const location = locations.find(p => p.position === review.position);
      const verdict = input.relations.sources[review.version]?.record.payload.verdict;
      if (location?.node.kind !== 'review' || typeof verdict !== 'string') continue;
      const destination = location.node.outcomes[verdict as keyof typeof location.node.outcomes];
      if (typeof destination === 'string' && group.has(destination)) {
        location.delivery_sources.forEach(source => group.add(source));
      }
    }
  } while (group.size !== size);
  return group;
}

function returnedDelivery(f: Facts, input: TaskTurnInput, o: ResponseObligation): DeliveryRelation | undefined {
  const review = input.relations.reviews?.find(r => r.version === o.source_version);
  const record = f.unique.get(o.source_version);
  const ref = record && earlierRef(f, record);
  const referencedReview = input.relations.reviews?.find(r => r.version === ref?.version);
  const exact = review?.delivery ?? referencedReview?.delivery ?? ref?.version;
  const delivery = input.relations.deliveries.find(d => d.version === exact);
  if (delivery) return delivery;
  // A normal reject/withdrawal may have no explicit ref. Its provider has already
  // established the return; use the normal family head at that source boundary.
  return last(input.relations.deliveries, d => d.version < o.source_version && d.family === o.response_family);
}

function baseline(f: Facts, input: TaskTurnInput, head: DeliveryRelation): void {
  const workflow = input.snapshot.workflow_snapshot;
  select(f, head.version);
  const group = workGroup(input, head);
  const peers = input.relations.deliveries.filter(d => d.family === head.family &&
    d.version <= head.version && d.position !== undefined && group.has(d.position));
  if (head.family === 'implementation') {
    // Runtime relations may establish a forward revision as an initial delivery. Its frozen
    // form ID still names a response form; do not reinterpret that ID here.
    const root = last(peers, d => f.unique.get(d.version)?.content_type === 'code_changes') ?? peers[0];
    for (const d of peers) if (!root || d.version >= root.version) select(f, d.version);
    // Applicable proposal is a normal work predecessor, not the latest design-shaped record.
    const proposal = last(input.relations.deliveries, d => d.family === 'proposal' && d.version < head.version &&
      positions(workflow).some(p => p.position === d.position && p.node.kind === 'work' && group.has(p.node.next)));
    if (proposal) select(f, proposal.version);
  }
  // Reference designs have no normal delivery relation and cannot replace the head.
  const work = positions(workflow).filter(p => group.has(p.position) && p.node.kind === 'work');
  for (const p of work) {
    if (p.node.kind !== 'work') continue;
    for (const reference of p.node.references ?? []) {
      for (const r of f.records) {
        if (r.role === reference.role && r.content_type === reference.deliver &&
          !input.relations.deliveries.some(d => d.version === r.version)) {
          select(f, r.version);
          tag(f, r.version, { kind: 'reference' });
        }
      }
    }
  }
}

function selectTask(f: Facts, input: TaskTurnInput, position: WorkflowPosition): void {
  const { relations, snapshot: { workflow_snapshot: workflow }, publication_guidance: guidance } = input;
  const node = position.node;
  if (node.kind !== 'work' && node.kind !== 'review') throw new Error('turn position must be a work or review node');
  classify(f, input);
  for (const r of f.records) {
    // Even duplicate human records are retained verbatim; ambiguity is still indexed.
    if (r.role === 'human' && f.unique.has(r.version)) f.selected.add(r.version);
    if (f.positions.get(r.version) === position.position && r.role === node.role &&
      (node.kind === 'work' || r.content_type === 'review' || f.supplements.has(r.version))) select(f, r.version);
  }
  const allowedReviews = new Set<number>();
  for (const review of relations.reviews ?? []) {
    if (review.position === position.position) allowedReviews.add(review.version);
  }
  const head = relations.chain && relations.chain.position === position.position
    ? relations.deliveries.find(d => d.version === relations.chain!.delivery) : undefined;
  if (node.kind === 'review') {
    if (head) {
      baseline(f, input, head);
      tag(f, head.version, { kind: 'current_delivery' });
      for (const review of relations.reviews ?? []) {
        if (review.delivery === head.version && review.version <= relations.chain!.predecessor &&
          position.review_ancestors.includes(review.position) && node.read_reviews?.includes(review.position)) {
          allowedReviews.add(review.version);
        }
      }
      if (node.review_of === 'previous_review' && !allowedReviews.has(relations.chain!.predecessor)) {
        gap(f, 'MISSING_OPEN_PREDECESSOR', [relations.chain!.predecessor]);
      }
    } else {
      gap(f, 'MISSING_REVIEW_CHAIN');
      // Known non-review candidates remain available without inventing a unique head.
      const candidates = relations.deliveries.filter(d => d.position && position.delivery_sources.includes(d.position));
      for (const source of new Set(candidates.map(d => d.position))) {
        const candidate = last(candidates, d => d.position === source && !d.withdrawn);
        if (candidate) baseline(f, input, candidate);
      }
    }
    allowedReviews.forEach(version => select(f, version));
  }
  if (node.kind === 'work') {
    for (const o of relations.obligations) {
      if (o.recipient_role === node.role && (o.disposition === 'pending' || o.disposition === 'waiting_dependency') &&
        obligationPosition(input, o) === undefined) gap(f, 'UNRESOLVED_RESPONSE_POSITION', [o.source_version]);
    }
    const ownObligations = relations.obligations.filter(o => obligationPosition(input, o) === position.position &&
      (o.disposition === 'pending' || o.disposition === 'waiting_dependency'));
    const selectedObligations = new Set<string>();
    const includeObligation = (o: ResponseObligation) => {
      if (selectedObligations.has(o.id)) return;
      selectedObligations.add(o.id);
      select(f, o.source_version);
      if (o.response_version !== undefined) select(f, o.response_version);
      const delivery = returnedDelivery(f, input, o);
      if (delivery) baseline(f, input, delivery);
      o.dependencies.forEach(id => {
        const dependency = relations.obligations.find(item => item.id === id);
        if (dependency) includeObligation(dependency);
        else gap(f, 'MISSING_DEPENDENCY');
      });
    };
    ownObligations.forEach(includeObligation);
    const entry = relations.work_entry;
    if (relations.status === position.position && entry?.source_version !== undefined) {
      const sourceReview = relations.reviews?.find(r => r.version === entry.source_version);
      const delivery = relations.deliveries.find(d => d.version === (sourceReview?.delivery ?? entry.source_version));
      if (delivery) baseline(f, input, delivery);
    }
    // Repair/reference selection uses runtime action phase, including rewritten forward forms.
    for (const action of guidance.by_role[node.role]?.actions ?? []) {
      const location = workflow.catalog.form_positions[action.form_id];
      if (location && (location.flow !== workflow.flow || location.position !== position.position)) continue;
      if (!location && action.phase !== 'repair') continue;
      for (const ref of action.references) {
        const r = f.unique.get(ref.version);
        if (action.phase === 'repair' && r?.role === node.role && f.positions.get(ref.version) === position.position) select(f, ref.version);
        if (action.phase === 'response' && ownObligations.some(o => o.source_version === ref.version)) select(f, ref.version);
        if (action.phase === 'initial' && !f.reviewSources.has(ref.version)) {
          const delivery = relations.deliveries.find(d => d.version === ref.version);
          if (delivery) baseline(f, input, delivery);
        }
      }
    }
    // A forward work entry may have no body yet, but its declared references still apply.
    for (const reference of node.references ?? []) for (const r of f.records) {
      if (r.role === reference.role && r.content_type === reference.deliver &&
        !relations.deliveries.some(d => d.version === r.version)) {
        select(f, r.version); tag(f, r.version, { kind: 'reference' });
      }
    }
  }
  // Typed direct supplements, never a general ref_version closure or cross-position grant.
  for (const r of f.records) {
    const target = f.supplements.get(r.version);
    if (target === undefined || !f.selected.has(target)) continue;
    if (f.reviewSources.has(r.version) && !f.selected.has(r.version)) {
      const targetPosition = f.positions.get(r.version);
      const open = targetPosition === position.position || [...allowedReviews].some(v =>
        v === target || f.positions.get(v) === targetPosition && f.supplements.get(target) === v);
      const owed = node.kind === 'work' && f.reviewSources.has(target);
      if (!open && !owed) continue;
    }
    select(f, r.version);
  }
  for (const d of relations.deliveries) {
    const next = relations.deliveries.find(other => other.version > d.version && other.family === d.family &&
      d.position !== undefined && workGroup(input, other).has(d.position));
    if (next) tag(f, d.version, { kind: 'replaced_by', version: next.version });
    for (const o of relations.obligations) {
      if (returnedDelivery(f, input, o)?.version === d.version) tag(f, d.version, { kind: 'returned', source_version: o.source_version });
    }
    if (d.withdrawn) {
      const source = relations.obligations.find(o => returnedDelivery(f, input, o)?.version === d.version &&
        f.unique.get(o.source_version)?.content_type === 'note');
      if (source) tag(f, d.version, { kind: 'withdrawn', source_version: source.source_version });
      else gap(f, 'MISSING_WITHDRAWAL_SOURCE', [d.version]);
    }
  }
  for (const o of relations.obligations) if (o.response_version !== undefined) {
    tag(f, o.source_version, { kind: 'responded_by', version: o.response_version });
  }
  const current = relations.deliveries.at(-1);
  if (node.kind === 'work' && current && !current.withdrawn) tag(f, current.version, { kind: 'current_delivery' });
}

/** Project every generated source copy, including nested route/diagnostic prose. */
export function projectPublicationGuidance(guidance: PublicationGuidance, full: ReadonlySet<number>): PublicationGuidanceView {
  const ref = (version: number): ContentRef => ({ version, visibility: full.has(version) ? 'full' : 'index' });
  return {
    schema_version: guidance.schema_version, catalog_version: guidance.catalog_version,
    basis_version: guidance.basis_version, scope: guidance.scope, quality: guidance.quality,
    by_role: Object.fromEntries(Object.entries(guidance.by_role).map(([role, group]) => [role, {
      actions: group.actions.map(action => ({
        ...structuredClone(action),
        references: action.references.map(r => ({ version: r.version, reason: `原文见 v${r.version}。` })),
        explanation: '动作及发布效果保持原指引；来源原文按版本读取。',
      })),
      pending_returns: group.pending_returns.map(o => ({
        id: o.id, source_version: o.source_version, source_kind: o.source_kind,
        content_ref: ref(o.source_version), recipient_role: o.recipient_role,
        response_family: o.response_family, dependencies: [...o.dependencies],
        route_evidence: { ...structuredClone(o.route_evidence), explanation: '路由事实保持原指引。' },
        ...(o.response_version !== undefined ? { response_version: o.response_version } : {}),
        disposition: o.disposition, explanation: '回应事实保持原指引；原文按版本读取。',
      })),
      messages: group.messages.length ? ['请核对动作、回应事实及来源引用。'] : [],
    }])),
    unresolved_returns: guidance.unresolved_returns.map(o => ({
      source_version: o.source_version, source_kind: o.source_kind, content_ref: ref(o.source_version),
      ...(o.target_state !== undefined ? { target_state: o.target_state } : {}),
      disposition: o.disposition, effect: structuredClone(o.effect), explanation: '未解析的回应来源，原文按版本读取。',
    })),
    field_definitions: structuredClone(guidance.field_definitions),
    diagnostics: guidance.diagnostics.map(d => ({
      code: d.code, ...(d.source_version !== undefined ? { source_version: d.source_version } : {}),
      explanation: '诊断代码保留；来源原文按版本读取。',
    })),
    messages: ['指引描述协作动作，不授予人工权限；原文按版本读取。'],
  };
}

export function selectTurnView(input: TaskTurnInput): TaskTurnView;
export function selectTurnView(input: ProjectTurnInput): ProjectTurnView;
export function selectTurnView(input: Input): ReadViewResult;
export function selectTurnView(input: Input): ReadViewResult {
  const { snapshot, publication_guidance: guidance } = input;
  const f = factsOf(snapshot.versions);
  const basis = f.records.reduce((max, r) => Math.max(max, r.version), 0);
  if (basis !== guidance.basis_version || guidance.scope !== input.scope) throw new Error('read view requires one complete guidance snapshot');
  if ((snapshot.task_id === PROJECT_TASK_ID) !== (input.scope === 'project')) throw new Error('read view scope does not match task');
  for (const [version, count] of f.counts) if (count !== 1) gap(f, 'AMBIGUOUS_VERSION', [version]);
  if (input.scope === 'task') {
    const workflow = input.snapshot.workflow_snapshot;
    if (!workflow || workflow.flow !== input.snapshot.flow || input.relations.flow !== workflow.flow ||
      input.relations.basis_version !== basis || input.relations.status !== input.snapshot.status) {
      throw new Error('read view requires matching frozen workflow and relations');
    }
    const position = positions(workflow).find(p => p.position === input.position);
    if (!position) throw new Error(`unknown frozen position: ${input.position}`);
    for (const d of input.relations.diagnostics) {
      // A completed reference is audit evidence, not missing turn material.
      if (d.code !== 'REFERENCE_COMPLETED') gap(f, d.code, d.source_version === undefined ? [] : [d.source_version]);
    }
    selectTask(f, input, position);
  } else {
    for (const r of f.records) if (r.role !== 'human' &&
      (r.content_type === 'review' || r.content_type === 'note' && r.payload.ref_version !== undefined)) f.reviewSources.add(r.version);
  }
  const quality: ReadViewQuality = f.gaps.length ? 'partial' : input.scope === 'project' ? 'not_applicable' : guidance.quality;
  const record_index: ReadRecordIndex[] = f.records.map(r => {
    const full = f.selected.has(r.version) || input.scope === 'task' && r.role === 'human';
    const hidden = r.role !== 'human' && f.reviewSources.has(r.version) && !full;
    const position = f.positions.get(r.version);
    return {
      version: r.version, role: r.role, content_type: r.content_type, timestamp: r.timestamp,
      ...(position ? { position } : {}), summary: hidden ? HIDDEN_REVIEW_SUMMARY : foldSummary(r.payload.summary),
      content_ref: { version: r.version, visibility: full ? 'full' : 'index' },
      relations: hidden ? [{ kind: position ? 'history' : 'unknown' }] : f.tags.get(r.version) ??
        [{ kind: position ? 'history' : 'unknown' }],
      ...(f.counts.get(r.version)! > 1 ? { ambiguous: true as const } : {}),
    };
  });
  const base = {
    task_id: snapshot.task_id, title: snapshot.title,
    ...(snapshot.description !== undefined ? { description: snapshot.description } : {}),
    versions: f.records.filter(r => f.selected.has(r.version) || input.scope === 'task' && r.role === 'human'), record_index,
    publication_guidance_view: projectPublicationGuidance(guidance, f.selected), quality, needs_context: f.gaps,
  };
  if (input.scope === 'project') return {
    ...base, read_view: { schema_version: 1, kind: 'turn', basis_version: basis, quality },
  };
  const task = input.snapshot;
  return {
    ...base, description: task.description, flow: task.flow, status: task.status,
    ...(task.cast ? { cast: structuredClone(task.cast) } : {}),
    ...(task.checkout ? { checkout: structuredClone(task.checkout) } : {}),
    workflow_snapshot: structuredClone(task.workflow_snapshot),
    ...(task.publication_options ? { publication_options: structuredClone(task.publication_options) } : {}),
    read_view: {
      schema_version: 1, kind: 'turn', basis_version: basis, quality,
      requested_position: input.position, current_position: task.status, is_current_position: input.position === task.status,
      workflow_digest: task.workflow_snapshot.digest, flow: task.flow,
    },
  };
}
