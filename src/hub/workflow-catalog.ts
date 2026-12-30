import type {
  CatalogForm,
  CatalogRule,
  RuleBinding,
} from '../protocol/record-catalog.js';
import type {
  NormalizedWorkflowDeclaration,
  WorkflowCatalog,
  WorkflowPosition,
} from '../protocol/workflow.js';
import { REVIEW_OUTCOMES, DECISION_OUTCOMES } from '../protocol/record-vocabulary.js';
import { matchWorkflowRule } from './workflow-matcher.js';

type FormReference = CatalogForm['reference']['target'];
type FormPhase = CatalogForm['phase'];
type CatalogAction = WorkflowCatalog['actions'][number];

const COMMON_FIELDS = ['payload.summary', 'payload.body'];

interface PositionFormInput {
  location: WorkflowPosition;
  role: string;
  contentType: string;
  phase: FormPhase;
  intent: string;
  reference: FormReference;
  outcomes?: readonly string[];
}

function createEnvelopes(): WorkflowCatalog['envelopes'][number][] {
  const families = [
    ['design', 'proposal'],
    ['code_changes', 'implementation'],
    ['revision', 'response'],
    ['review', 'assessment'],
    ['note', 'note'],
    ['decision', 'decision'],
  ];
  return families.map(([contentType, family]) => ({
    id: `${family}-envelope`,
    content_type: contentType!,
    constants: {},
  }));
}

function formFamily(contentType: string): string {
  if (contentType === 'design') return 'proposal';
  if (contentType === 'review') return 'assessment';
  if (contentType === 'decision') return 'decision';
  if (contentType === 'note') return 'note';
  return 'implementation';
}

function isCodeDelivery(contentType: string): boolean {
  return contentType === 'code_changes' || contentType === 'revision';
}

function formFields(input: PositionFormInput): string[] {
  const fields = [...COMMON_FIELDS];
  if (input.reference !== 'none') fields.push('payload.ref_version');
  if (isCodeDelivery(input.contentType)) fields.push('payload.commits');
  if (input.outcomes) {
    fields.push(input.contentType === 'review' ? 'payload.verdict' : 'payload.decision');
  }
  if (input.contentType === 'review') fields.push('payload.exit_conditions');
  return fields;
}

function outcomePayload(contentType: string, outcome: string | undefined) {
  if (contentType === 'review') return { verdict: outcome };
  if (contentType === 'decision') return { decision: outcome };
  return {};
}

function actionLifecycle(
  phase: FormPhase,
  outcome: string | undefined,
  reviewGate: boolean | undefined,
): RuleBinding['lifecycle'] {
  if (phase === 'evaluation') {
    const returnsToWork = outcome?.startsWith('fail_') && !reviewGate;
    return ['evaluation', ...(returnsToWork ? ['return' as const] : [])];
  }
  if (phase === 'withdrawal') return ['withdrawal', 'return'];
  if (phase === 'reference') return ['reference'];
  if (phase === 'decision') {
    if (outcome === 'reject') return ['return'];
    if (outcome === 'close') return ['end', 'clear-warnings'];
    return ['end'];
  }
  return ['delivery'];
}

function catalogFields(): WorkflowCatalog['fields'] {
  return [
    ...COMMON_FIELDS.map(path => ({
      path,
      shape: path.endsWith('body') ? 'nonempty-markdown' : 'nonempty-string',
      meaning: path,
      source: 'author' as const,
      required: 'always' as const,
    })),
    {
      path: 'payload.ref_version', shape: 'earlier-version',
      meaning: 'position-local primary object', source: 'machine', required: 'form',
    },
    {
      path: 'payload.commits', shape: 'string-array',
      meaning: 'committed change evidence', source: 'author', required: 'code-change',
    },
    {
      path: 'input.code_changed', shape: 'boolean',
      meaning: 'author change declaration', source: 'author', required: 'form',
    },
    {
      path: 'input.no_code_reason', shape: 'nonempty-string',
      meaning: 'reason for no change', source: 'author', required: 'optional',
    },
    {
      path: 'payload.verdict', shape: 'outcome',
      meaning: 'author verdict', source: 'selection', required: 'form',
    },
    {
      path: 'payload.decision', shape: 'outcome',
      meaning: 'human decision', source: 'selection', required: 'form',
    },
    {
      path: 'payload.ack', shape: 'boolean',
      meaning: 'clear previous non-gate warnings', source: 'machine', required: 'form',
    },
    {
      path: 'payload.exit_conditions', shape: 'json',
      meaning: 'optional per-condition evidence, independent of the overall verdict',
      source: 'author', required: 'optional',
    },
  ];
}

/** Owns the ordered form/action/binding collections for a single compilation. */
class CatalogBuilder {
  private readonly forms: CatalogForm[] = [];
  private readonly formPositions: Record<string, { flow: string; position: string }> = {};
  private readonly actions: CatalogAction[] = [];
  private readonly bindings: RuleBinding[];
  private readonly envelopes = createEnvelopes();

  constructor(private readonly rules: readonly CatalogRule[]) {
    this.bindings = rules.map(rule => ({
      rule_id: rule.id,
      kind: rule.warning ? 'diagnostic' : 'normal',
      forms: [],
      lifecycle: [],
    }));
  }

  private addForm(input: PositionFormInput): void {
    const { location, role, contentType, phase, intent, reference, outcomes } = input;
    const family = formFamily(contentType);
    const outcomeSet = contentType === 'review' ? 'assessment' : 'human-choice';
    const envelope = this.envelopes.find(entry => entry.content_type === contentType)!;
    const id = [location.flow, location.position, role, contentType, phase, intent]
      .map(encodeURIComponent).join(':');
    this.forms.push({
      id,
      label: `${role} ${contentType}`,
      authors: [role],
      family,
      phase,
      intent,
      envelope: phase === 'withdrawal' ? 'withdrawal-envelope' : envelope.id,
      body_template: `${family}.${phase}`,
      fields: formFields(input),
      reference: { target: reference, required: reference !== 'none' },
      ...(outcomes ? {
        outcome_set: outcomeSet,
        outcome_values: outcomes,
      } : {}),
      ...(isCodeDelivery(contentType) ? {
        code_evidence: { changed: 'input.code_changed', reason: 'input.no_code_reason' },
      } : {}),
    });
    this.formPositions[id] = { flow: location.flow, position: location.position };
    for (const outcome of outcomes ?? [undefined]) this.addAction(id, input, outcome);
  }

  private addAction(id: string, input: PositionFormInput, outcome: string | undefined): void {
    const { location, role, contentType, phase } = input;
    const payload = outcomePayload(contentType, outcome);
    const rule = matchWorkflowRule(this.rules, location.position, {
      role, content_type: contentType, payload,
    }, location.flow)!;
    const destination = rule.to ?? location.position;
    this.actions.push({
      id: `${id}:${outcome ?? ''}`,
      form: id,
      flow: location.flow,
      position: location.position,
      role,
      rule_id: rule.id,
      to: destination,
      route: rule.reviewGate ? 'human' : 'normal',
      ...(outcome ? { outcome } : {}),
    });
    const binding = this.bindings.find(entry => entry.rule_id === rule.id)!;
    const lifecycle = actionLifecycle(phase, outcome, rule.reviewGate);
    this.bindings[this.bindings.indexOf(binding)] = {
      ...binding,
      forms: [...new Set([...binding.forms, id])],
      lifecycle: [...new Set([...binding.lifecycle, ...lifecycle])],
    };
  }

  addPosition(location: WorkflowPosition): void {
    const node = location.node;
    if (node.kind === 'work') {
      this.addWorkForms(location, node);
    } else if (node.kind === 'review') {
      // previous_review is carried in the position, separately from the
      // catalog's general delivery reference category.
      this.addForm({
        location, role: node.role, contentType: 'review', phase: 'evaluation',
        intent: 'evaluate', reference: 'delivery',
        outcomes: ['pass', 'blocked_external', 'fail_code', 'fail_design'],
      });
      if (node.withdraw) {
        this.addForm({
          location, role: node.withdraw.role, contentType: 'note', phase: 'withdrawal',
          intent: 'withdraw', reference: 'source',
        });
      }
    } else if (node.kind === 'gate') {
      this.addForm({
        location, role: 'human', contentType: 'decision', phase: 'decision',
        intent: 'decide', reference: 'none', outcomes: ['approve', 'reject'],
      });
    }
  }

  private addWorkForms(
    location: WorkflowPosition,
    node: Extract<WorkflowPosition['node'], { kind: 'work' }>,
  ): void {
    for (const delivery of node.deliver) {
      const isRevision = delivery === 'revision';
      this.addForm({
        location, role: node.role, contentType: delivery,
        phase: isRevision ? 'response' : 'initial',
        intent: isRevision ? 'respond' : 'deliver',
        reference: isRevision ? 'return' : 'none',
      });
      if (delivery === 'design') {
        this.addForm({
          location, role: node.role, contentType: delivery, phase: 'response',
          intent: 'respond', reference: 'return',
        });
      }
    }
    for (const reference of node.references ?? []) {
      this.addForm({
        location, role: reference.role, contentType: 'design', phase: 'reference',
        intent: 'reference', reference: 'none',
      });
    }
  }

  private addProtocolForm(
    role: string,
    phase: FormPhase,
    intent: string,
    reference: FormReference,
  ): void {
    this.forms.push({
      id: `protocol:${role}:${intent}`,
      label: intent,
      authors: [role],
      family: 'note',
      phase,
      intent,
      envelope: phase === 'ack' ? 'ack-envelope' : 'note-envelope',
      body_template: 'common.note',
      fields: [
        ...COMMON_FIELDS,
        ...(reference === 'none' ? [] : ['payload.ref_version']),
        ...(phase === 'repair' ? ['payload.exit_conditions'] : []),
      ],
      reference: { target: reference, required: reference !== 'none' },
    });
  }

  addProtocolForms(declaration: NormalizedWorkflowDeclaration): void {
    const authors = [...declaration.roles.map(role => role.id), 'human'];
    for (const role of authors) {
      this.addProtocolForm(role, 'supplement', 'explain', 'none');
      this.addProtocolForm(role, 'repair', 'repair', 'source');
      if (role === 'human') this.addProtocolForm(role, 'ack', 'acknowledge', 'none');
    }
  }

  bindProtocolNotes(): void {
    const protocolForms = this.forms.filter(form => form.id.startsWith('protocol:'));
    for (const rule of this.rules) {
      if (rule.when.content_type !== 'note' || rule.when.role) continue;
      const isAck = rule.when.ack === 'true';
      const formIds = protocolForms.filter(form => {
        if (isAck) return form.intent === 'acknowledge';
        return form.intent === 'explain' || form.intent === 'repair';
      }).map(form => form.id);
      const index = this.bindings.findIndex(binding => binding.rule_id === rule.id);
      this.bindings[index] = {
        rule_id: rule.id,
        kind: 'normal',
        forms: formIds,
        lifecycle: isAck ? ['clear-warnings'] : ['supplement'],
      };
    }
  }

  addCloseForms(positions: WorkflowPosition[]): void {
    // Close is available at every declared position, including closed.
    // Its intent keeps the ID distinct from the gate's decision form.
    for (const location of positions) {
      this.addForm({
        location, role: 'human', contentType: 'decision', phase: 'decision',
        intent: 'close', reference: 'none', outcomes: ['close'],
      });
    }
  }

  finish(
    declaration: NormalizedWorkflowDeclaration,
    positions: WorkflowPosition[],
  ): WorkflowCatalog {
    if (new Set(this.forms.map(form => form.id)).size !== this.forms.length) {
      throw new Error('duplicate workflow form');
    }
    const specialEnvelopes = [
      { id: 'ack-envelope', content_type: 'note', constants: { ack: true } },
      { id: 'withdrawal-envelope', content_type: 'note', constants: { ack: false } },
    ];
    return {
      roles: [
        ...declaration.roles.map(role => ({
          id: role.id, label: role.name, waiting_for: `agent:${role.id}`, human: false,
        })),
        { id: 'human', label: 'human', waiting_for: 'human', human: true },
      ],
      fields: catalogFields(),
      outcomes: [
        { id: 'assessment', field: 'verdict', outcomes: REVIEW_OUTCOMES },
        { id: 'human-choice', field: 'decision', outcomes: DECISION_OUTCOMES },
      ],
      envelopes: [...this.envelopes, ...specialEnvelopes],
      body_templates: [...new Set(this.forms.map(form => form.body_template))],
      forms: this.forms,
      bindings: this.bindings,
      dependencies: [],
      flows: declaration.flows.map(flow => ({
        id: flow.id,
        start: flow.start,
        exception_gate: flow.exception_gate,
        closed: Object.keys(flow.nodes).find(position =>
          flow.nodes[position]!.kind === 'closed')!,
      })),
      positions,
      form_positions: this.formPositions,
      actions: this.actions,
    };
  }
}

/** Position-local forms, return routes and reading facts. No built-in role lookup. */
export function buildWorkflowCatalog(
  declaration: NormalizedWorkflowDeclaration,
  positions: WorkflowPosition[],
  rules: readonly CatalogRule[],
): WorkflowCatalog {
  const builder = new CatalogBuilder(rules);
  for (const position of positions) builder.addPosition(position);
  builder.addProtocolForms(declaration);
  builder.bindProtocolNotes();
  builder.addCloseForms(positions);
  return builder.finish(declaration, positions);
}
