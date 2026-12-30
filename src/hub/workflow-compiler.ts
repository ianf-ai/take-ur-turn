import { REVIEW_VERDICTS } from '../protocol/record-vocabulary.js';
import type { CatalogRule, CatalogPredicate } from '../protocol/record-catalog.js';
import type {
  CompiledWorkflow,
  NormalizedWorkflowDeclaration,
  StateProperties,
  WorkflowDelivery,
  WorkflowDiagnostic,
  WorkflowNode,
  WorkflowPosition,
  WorkflowRuleEffect,
} from '../protocol/workflow.js';
import { validateWorkflow, WorkflowCompileError, pointer } from './workflow-validation.js';
import { buildWorkflowCatalog } from './workflow-catalog.js';
import { matchWorkflowRule } from './workflow-matcher.js';
export { WorkflowCompileError, validateWorkflow } from './workflow-validation.js';

type DeclaredFlow = NormalizedWorkflowDeclaration['flows'][number];
type DeclaredNode = DeclaredFlow['nodes'][string];
type WorkNode = Extract<DeclaredNode, { kind: 'work' }>;
type ReviewNode = Extract<DeclaredNode, { kind: 'review' }>;
type GateNode = Extract<DeclaredNode, { kind: 'gate' }>;

interface Row {
  rank: number;
  template: string;
  flow: string;
  authors: string[];
  when: CatalogPredicate;
  to?: string;
  warning?: string;
  retainWarnings?: string;
  reviewGate?: boolean;
  effects: WorkflowRuleEffect[];
}

export function stateProperties(node: WorkflowNode): StateProperties {
  let kind: StateProperties['kind'];
  let waitingFor: StateProperties['waiting_for'];

  if (node.kind === 'work') {
    kind = node.deliver.includes('design') ? 'proposal' : 'implementation';
    waitingFor = `agent:${node.role}`;
  } else if (node.kind === 'review') {
    kind = 'assessment';
    waitingFor = `agent:${node.role}`;
  } else {
    kind = node.kind;
    waitingFor = node.kind === 'gate' ? 'human' : 'none';
  }

  return {
    kind,
    waiting_for: waitingFor,
    terminal: node.kind === 'closed',
    absorbing: node.kind === 'closed',
    human_gate: node.kind === 'gate',
  };
}

function createRuleBuilder(declaration: NormalizedWorkflowDeclaration) {
  const rows: Row[] = [];
  const allAuthors = [...declaration.roles.map(role => role.id), 'human'];

  function effect(
    flow: DeclaredFlow,
    position: string,
    to: string,
    normal: boolean,
    extra: Partial<WorkflowRuleEffect> = {},
  ): WorkflowRuleEffect {
    return {
      flow: flow.id,
      position,
      to,
      normal,
      enters_gate: position !== to && flow.nodes[to]?.kind === 'gate',
      leaves_gate: flow.nodes[position]?.kind === 'gate' && position !== to,
      counts_round: false,
      ...extra,
    };
  }

  function addRow(
    rank: number,
    template: string,
    flow: string,
    authors: readonly string[],
    when: CatalogPredicate,
    effects: WorkflowRuleEffect[],
    extra: Partial<Row> = {},
  ): void {
    rows.push({
      rank,
      template,
      flow,
      authors: allAuthors.filter(author => authors.includes(author)),
      when,
      effects,
      ...extra,
    });
  }

  return { rows, allAuthors, effect, addRow };
}

type RuleBuilder = ReturnType<typeof createRuleBuilder>;

function reviewMetadata(node: ReviewNode): NonNullable<WorkflowRuleEffect['review']> {
  return {
    after: node.after,
    review_of: node.review_of,
    read_reviews: node.read_reviews,
    outcomes: node.outcomes,
  };
}

function addProtocolRows(builder: RuleBuilder, flow: DeclaredFlow): void {
  const entries = Object.entries(flow.nodes);
  const closed = entries.find(([, node]) => node.kind === 'closed')![0];
  const allEffects = (to?: string, normal = true) => entries.map(([position]) =>
    builder.effect(flow, position, to ?? position, normal));

  builder.addRow(1, 'ack-note', flow.id, ['human'], {
    content_type: 'note', ack: 'true',
  }, allEffects(), { retainWarnings: 'review-gate' });
  builder.addRow(2, 'ordinary-note', flow.id, builder.allAuthors, {
    content_type: 'note',
  }, allEffects());
  builder.addRow(3, 'close', flow.id, ['human'], {
    content_type: 'decision', decision: ['close'],
  }, allEffects(closed), { to: closed, retainWarnings: 'none' });
  builder.addRow(4, 'closed-absorb', flow.id, [], {
    status: [closed],
  }, [builder.effect(flow, closed, closed, false)], { warning: 'CLOSED_ABSORB' });

  const exceptionEffects = allEffects(flow.exception_gate, false).map(effect => {
    const node = flow.nodes[effect.position]!;
    if (node.kind === 'review') {
      return { ...effect, review: reviewMetadata(node) };
    }
    return effect;
  });
  builder.addRow(13, 'review-human-gate', flow.id, [], {
    content_type: 'review', verdict: REVIEW_VERDICTS,
  }, exceptionEffects, {
    to: flow.exception_gate, warning: 'OUT_OF_TABLE', reviewGate: true,
  });
  builder.addRow(22, 'out-of-table', flow.id, [], {}, allEffects(undefined, false), {
    warning: 'OUT_OF_TABLE',
  });
}

function deliveryTemplate(
  delivery: WorkflowDelivery,
  target: DeclaredNode['kind'],
  deliveryCount: number,
): [number, string] {
  if (delivery === 'design') {
    if (target === 'review') return [5, 'design-review'];
    if (target === 'work') return [6, 'design-implement'];
    return [6.5, 'design-approval'];
  }
  if (delivery === 'code_changes') {
    if (target === 'review') return [8, 'code-review'];
    if (target === 'gate') return [9, 'solo-code-approval'];
    return [8.5, 'code-work'];
  }
  if (target === 'gate') return [17, 'solo-revision-approval'];
  if (deliveryCount === 1) return [15, 'revision-review'];
  return [16, 'full-initial-revision'];
}

function countsDeliveryRound(
  flow: DeclaredFlow,
  delivery: WorkflowDelivery,
  target: DeclaredNode['kind'],
): boolean {
  if (target !== 'review' && target !== 'gate') return false;
  if (delivery !== 'design') return true;
  return !Object.entries(flow.nodes).some(([, node]) =>
    node.kind === 'work' && node.deliver.some(type => type !== 'design'));
}

function addWorkRows(
  builder: RuleBuilder,
  flow: DeclaredFlow,
  position: string,
  node: WorkNode,
): void {
  const target = flow.nodes[node.next]!.kind;
  for (const delivery of node.deliver) {
    const [rank, template] = deliveryTemplate(delivery, target, node.deliver.length);
    const effect = builder.effect(flow, position, node.next, true, {
      delivery,
      counts_round: countsDeliveryRound(flow, delivery, target),
    });
    builder.addRow(rank, template, flow.id, [node.role], {
      status: [position], content_type: delivery,
    }, [effect], { to: node.next });
  }
  if (node.references?.length) {
    builder.addRow(7, 'reference-design', flow.id,
      node.references.map(reference => reference.role), {
        status: [position], content_type: 'design',
      }, [builder.effect(flow, position, position, true)]);
  }
}

function expectedRevisionPositions(
  flow: DeclaredFlow,
  position: string,
  verdict: 'fail_code' | 'fail_design',
  destination: string,
  positions: WorkflowPosition[],
): string[] {
  const redesign = flow.nodes[destination]!;
  const implementation = redesign.kind === 'work' ? flow.nodes[redesign.next] : undefined;
  const chain = positions.find(entry => entry.flow === flow.id && entry.position === position)!;
  if (verdict !== 'fail_design' || redesign.kind !== 'work') return [];
  if (implementation?.kind !== 'work') return [];
  if (!implementation.deliver.includes('code_changes')) return [];
  if (!implementation.deliver.includes('revision')) return [];
  if (!chain.delivery_sources.includes(redesign.next)) return [];
  return [redesign.next];
}

function addReviewRows(
  builder: RuleBuilder,
  flow: DeclaredFlow,
  position: string,
  node: ReviewNode,
  positions: WorkflowPosition[],
): void {
  const review = reviewMetadata(node);
  if (node.withdraw) {
    builder.addRow(0, 'executor-note-reclaim', flow.id, [node.withdraw.role], {
      content_type: 'note', status: [position], role: node.withdraw.role, ack: 'not-true',
    }, [builder.effect(flow, position, node.withdraw.to, true, { review })], {
      to: node.withdraw.to,
    });
  }

  const destination = node.outcomes.pass as string;
  const successTemplate = flow.nodes[destination]!.kind === 'gate'
    ? 'review-approval' : 'review-advance';
  builder.addRow(10, successTemplate, flow.id, [node.role], {
    status: [position], content_type: 'review', verdict: ['pass', 'blocked_external'],
  }, [builder.effect(flow, position, destination, true, { review })], {
    to: destination,
  });

  for (const verdict of ['fail_code', 'fail_design'] as const) {
    const destination = node.outcomes[verdict];
    // Explicit human routes use the diagnostic catch-all.
    if (typeof destination !== 'string') continue;
    const expected = expectedRevisionPositions(flow, position, verdict, destination, positions);
    const effect = builder.effect(flow, position, destination, true, {
      review,
      ...(expected.length ? { expected_revision: expected } : {}),
    });
    const rank = verdict === 'fail_code' ? 11 : 12;
    const template = verdict === 'fail_code' ? 'review-fail-code' : 'review-fail-design';
    builder.addRow(rank, template, flow.id, [node.role], {
      status: [position], content_type: 'review', verdict: [verdict],
    }, [effect], { to: destination });
  }
  builder.addRow(14, 'invalid-review', flow.id, [], {
    status: [position], content_type: 'review',
  }, [builder.effect(flow, position, position, false, { review })], {
    warning: 'INVALID_VERDICT',
  });
}

function rejectionTemplate(destination: DeclaredNode): [number, string] {
  if (destination.kind === 'work') {
    if (destination.deliver.includes('design')) return [20, 'reject-redesign'];
    if (destination.deliver.length === 1 && destination.deliver[0] === 'revision') {
      return [19, 'reject-revise'];
    }
  }
  return [21, 'reject-implement'];
}

function addGateRows(
  builder: RuleBuilder,
  flow: DeclaredFlow,
  position: string,
  node: GateNode,
): void {
  builder.addRow(18, 'approve', flow.id, ['human'], {
    status: [position], content_type: 'decision', decision: ['approve'],
  }, [builder.effect(flow, position, node.approve, true)], {
    to: node.approve, retainWarnings: 'other',
  });
  const [rank, template] = rejectionTemplate(flow.nodes[node.reject]!);
  builder.addRow(rank, template, flow.id, ['human'], {
    status: [position], content_type: 'decision', decision: ['reject'],
  }, [builder.effect(flow, position, node.reject, true)], {
    to: node.reject, retainWarnings: 'other',
  });
}

/** Extend withdrawal only into flows where its guard state cannot exist. */
function addDormantWithdrawals(builder: RuleBuilder, flows: DeclaredFlow[]): void {
  const withdrawals = builder.rows.filter(row => row.rank === 0);
  for (const withdrawal of withdrawals) {
    for (const flow of flows) {
      const guard = withdrawal.when.status![0]!;
      const alreadyDeclared = builder.rows.some(row =>
        row.rank === 0 && row.flow === flow.id && row.when.status?.[0] === guard);
      if (Object.hasOwn(flow.nodes, guard) || alreadyDeclared) continue;
      const hasAuthor = Object.values(flow.nodes).some(node =>
        node.kind === 'work' && node.role === withdrawal.when.role &&
        node.deliver.includes('code_changes'));
      if (!hasAuthor) continue;
      builder.addRow(0, withdrawal.template, flow.id, withdrawal.authors, withdrawal.when, [
        builder.effect(flow, guard, withdrawal.to!, false, { dormant: true }),
      ], { to: withdrawal.to! });
    }
  }
}

function groupEquivalentRows(rows: Row[]): Row[][] {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const { flow: _flow, effects: _effects, ...equivalentFields } = row;
    const key = JSON.stringify(equivalentFields);
    const group = groups.get(key) ?? [];
    if (!group.some(member => member.flow === row.flow)) group.push(row);
    groups.set(key, group);
  }
  const compare = (left: string, right: string) => {
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  };
  return [...groups.values()].sort((left, right) =>
    left[0]!.rank - right[0]!.rank ||
    compare(JSON.stringify(left[0]!.when), JSON.stringify(right[0]!.when)));
}

function mergeRows(rows: Row[], allFlows: string[]) {
  const counts = new Map<string, number>();
  const rules: CatalogRule[] = [];
  const ruleEffects: Record<string, WorkflowRuleEffect[]> = {};
  for (const group of groupEquivalentRows(rows)) {
    const row = group[0]!;
    const count = (counts.get(row.template) ?? 0) + 1;
    counts.set(row.template, count);
    const id = count === 1 ? row.template : `${row.template}-${count}`;
    const flows = allFlows.filter(flow => group.some(member => member.flow === flow));
    const when = flows.length === allFlows.length ? row.when : { flow: flows, ...row.when };
    rules.push({
      id,
      authors: row.authors,
      when,
      ...(row.to !== undefined ? { to: row.to } : {}),
      ...(row.warning ? { warning: row.warning } : {}),
      ...(row.retainWarnings ? { retainWarnings: row.retainWarnings } : {}),
      ...(row.reviewGate ? { reviewGate: true } : {}),
    });
    ruleEffects[id] = allFlows.flatMap(flow => group
      .filter(member => member.flow === flow)
      .flatMap(member => member.effects));
  }
  return { rules, ruleEffects };
}

/** Compile protocol 1 without loading files, configuration, roles.json or the clock. */
export function compile(value: unknown): CompiledWorkflow {
  const { declaration, positions } = validateWorkflow(value);
  const builder = createRuleBuilder(declaration);
  const initial: Record<string, string> = {};
  const states: Record<string, Record<string, StateProperties>> = {};

  for (const flow of declaration.flows) {
    initial[flow.id] = flow.start;
    states[flow.id] = {};
    addProtocolRows(builder, flow);
    for (const [position, node] of Object.entries(flow.nodes)) {
      states[flow.id]![position] = stateProperties(node);
      if (node.kind === 'work') addWorkRows(builder, flow, position, node);
      else if (node.kind === 'review') addReviewRows(builder, flow, position, node, positions);
      else if (node.kind === 'gate') addGateRows(builder, flow, position, node);
    }
  }
  addDormantWithdrawals(builder, declaration.flows);
  const allFlows = declaration.flows.map(flow => flow.id);
  const { rules, ruleEffects } = mergeRows(builder.rows, allFlows);
  const result = {
    rules,
    initial,
    states,
    catalog: buildWorkflowCatalog(declaration, positions, rules),
    ruleEffects,
  };
  verifyCompiledWorkflow(result);
  return result;
}

type AuditReporter = (flow: string, position: string, reason: string) => void;
interface AuditRecord {
  role: string;
  content_type: string;
  payload: { ack: boolean | undefined; verdict: string | undefined; decision: string | undefined };
}

function* protocolEnvelopes(machine: CompiledWorkflow): Generator<AuditRecord> {
  const contentTypes = ['design', 'code_changes', 'revision', 'review', 'note', 'decision', 'unknown'];
  for (const contentType of contentTypes) {
    for (const role of [...machine.catalog.roles.map(role => role.id), 'host', 'unknown']) {
      for (const ack of [true, false, undefined]) {
        for (const verdict of [...REVIEW_VERDICTS, 'invalid', undefined]) {
          for (const decision of ['approve', 'reject', 'close', 'invalid', undefined]) {
            yield { role, content_type: contentType, payload: { ack, verdict, decision } };
          }
        }
      }
    }
  }
}

function expectedEnvelopeEffect(
  machine: CompiledWorkflow,
  position: WorkflowPosition,
  record: AuditRecord,
) {
  const { flow, node } = position;
  const { role, content_type: contentType, payload: { ack, verdict, decision } } = record;
  let destination = position.position;
  let warning: string | undefined;
  let retention = 'all';
  let reviewGate = false;

  if (contentType === 'note') {
    if (ack !== true && node.kind === 'review' && node.withdraw?.role === role) {
      destination = node.withdraw.to;
    }
    if (ack === true) retention = 'review-gate';
  } else if (contentType === 'decision' && decision === 'close') {
    destination = Object.entries(machine.states[flow]!).find(([, state]) => state.absorbing)![0];
    retention = 'none';
  } else if (node.kind === 'closed') {
    warning = 'CLOSED_ABSORB';
  } else if (node.kind === 'work' && node.deliver.includes(contentType as WorkflowDelivery)) {
    destination = node.next;
  } else if (node.kind === 'work' && contentType === 'design' && node.references?.length) {
    // Reference design is a self loop.
  } else if (contentType === 'review' &&
    REVIEW_VERDICTS.includes(verdict as typeof REVIEW_VERDICTS[number])) {
    const target = node.kind === 'review'
      ? node.outcomes[verdict as keyof typeof node.outcomes] : undefined;
    if (typeof target === 'string') {
      destination = target;
    } else {
      destination = typeof target === 'object'
        ? target.human : machine.catalog.flows.find(entry => entry.id === flow)!.exception_gate;
      warning = 'OUT_OF_TABLE';
      reviewGate = true;
    }
  } else if (node.kind === 'review' && contentType === 'review') {
    warning = 'INVALID_VERDICT';
  } else if (node.kind === 'gate' && contentType === 'decision' &&
    (decision === 'approve' || decision === 'reject')) {
    destination = node[decision];
    retention = 'other';
  } else {
    warning = 'OUT_OF_TABLE';
  }
  return { destination, warning, retention, reviewGate };
}

function verifyRuleMatches(machine: CompiledWorkflow, report: AuditReporter): void {
  for (const position of machine.catalog.positions) {
    const { flow, position: status } = position;
    for (const record of protocolEnvelopes(machine)) {
      const actual = matchWorkflowRule(machine.rules, status, record, flow);
      if (!actual) {
        report(flow, status, 'missing total fallback');
        continue;
      }
      if (actual.to !== undefined && !Object.hasOwn(machine.states[flow]!, actual.to)) {
        report(flow, status, 'transition to absent state');
      }
      const expected = expectedEnvelopeEffect(machine, position, record);
      const differs = (actual.to ?? status) !== expected.destination ||
        actual.warning !== expected.warning ||
        (actual.retainWarnings ?? 'all') !== expected.retention ||
        !!actual.reviewGate !== expected.reviewGate;
      if (differs) {
        const { verdict, decision } = record.payload;
        report(flow, status,
          `first-match disagrees with declared ${record.content_type}/${String(verdict)}/${String(decision)}`);
      }
    }
  }
}

function verifyCatalogActions(machine: CompiledWorkflow, report: AuditReporter): void {
  for (const action of machine.catalog.actions) {
    const form = machine.catalog.forms.find(form => form.id === action.form)!;
    const envelope = machine.catalog.envelopes.find(envelope => envelope.id === form.envelope)!;
    let outcomeFields = {};
    if (form.outcome_set === 'assessment') outcomeFields = { verdict: action.outcome };
    else if (form.outcome_set === 'human-choice') outcomeFields = { decision: action.outcome };
    const payload = { ...envelope.constants, ...outcomeFields };
    const actual = matchWorkflowRule(machine.rules, action.position, {
      role: action.role, content_type: envelope.content_type, payload,
    }, action.flow);
    if (actual?.id !== action.rule_id || (actual.to ?? action.position) !== action.to ||
      (!actual.reviewGate && !actual.authors.includes(action.role))) {
      report(action.flow, action.position, 'catalog action is shadowed or has no author');
    }
  }
}

/** Finite protocol-envelope audit, independent of template grouping and IDs. */
export function verifyCompiledWorkflow(machine: CompiledWorkflow): void {
  const errors: WorkflowDiagnostic[] = [];
  const report: AuditReporter = (flow, position, reason) => errors.push({
    code: 'COMPILED',
    path: pointer(['flows', machine.catalog.flows.findIndex(entry => entry.id === flow),
      'nodes', position]),
    reference: position,
    reason,
  });
  if (new Set(machine.rules.map(rule => rule.id)).size !== machine.rules.length) {
    report('*', '*', 'duplicate rule id');
  }
  verifyRuleMatches(machine, report);
  verifyCatalogActions(machine, report);
  if (errors.length) throw new WorkflowCompileError(errors.slice(0, 32));
}
