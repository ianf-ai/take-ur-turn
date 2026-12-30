/** Explicit Host composition. Task cards consume their frozen workflow; the
 * task-free command uses the packaged frozen legacy product for stable bytes. */
import { readFileSync } from 'node:fs';
import type { CompiledWorkflow, LegacyWorkflowBaseline, WorkflowSnapshot } from '../../protocol/workflow.js';
import type { RecordCatalog } from '../../protocol/record-catalog.js';
import { hostVocabulary } from '../../skill-engine/host-protocol-data.js';
import { ROLE_DATA } from '../../hub/role-catalog.js';
import { machineFile } from '../../hub/builtin-machine.js';
import { RECORD_CATALOG } from '../../hub/record-catalog-data.js';
import { renderHostSkill } from '../../skill-engine/host-skill.js';
import type { HostMachine, HostVocabulary } from '../../skill-engine/host-protocol.js';

export const HOST_VOCABULARY = hostVocabulary(ROLE_DATA.roles.filter(role => role.kind === 'worker'));

/** Preserve presentation order and labels while taking every machine fact from
 * frozen data. No static rule table, compiler, or task storage is consulted. */
export function hostProtocolInputs(workflow: CompiledWorkflow, vocabulary = HOST_VOCABULARY, selectedFlow?: string) {
  const routes = new Map<string, string>();
  let sharedRoutes = true;
  for (const states of Object.values(workflow.states)) for (const [id, state] of Object.entries(states)) {
    const previous = routes.get(id);
    if (previous !== undefined && previous !== state.waiting_for) sharedRoutes = false;
    routes.set(id, state.waiting_for);
  }
  let rules = workflow.rules, initial = workflow.initial, sourceCatalog = workflow.catalog;
  // The existing combined cards are lossless when shared positions agree.
  // Otherwise select the task's flow before flattening its position routes.
  if (!sharedRoutes) {
    if (!selectedFlow || !Object.hasOwn(workflow.states, selectedFlow)) throw new Error('Host cards require a selected workflow flow');
    const states = workflow.states[selectedFlow]!;
    routes.clear();
    for (const [id, state] of Object.entries(states)) routes.set(id, state.waiting_for);
    initial = { [selectedFlow]: workflow.initial[selectedFlow]! };
    rules = workflow.rules.flatMap(rule => {
      if (rule.when.flow && !rule.when.flow.includes(selectedFlow)) return [];
      const statuses = rule.when.status?.filter(id => Object.hasOwn(states, id));
      if (statuses && !statuses.length) return [];
      return [{ ...rule, when: { ...rule.when,
        ...(rule.when.flow ? { flow: [selectedFlow] } : {}),
        ...(statuses ? { status: statuses } : {}) } }];
    });
    const forms = workflow.catalog.forms.filter(form => {
      const position = workflow.catalog.form_positions[form.id];
      return !position || position.flow === selectedFlow;
    });
    const formIds = new Set(forms.map(form => form.id)), ruleIds = new Set(rules.map(rule => rule.id));
    sourceCatalog = { ...workflow.catalog, forms,
      bindings: workflow.catalog.bindings.filter(binding => ruleIds.has(binding.rule_id))
        .map(binding => ({ ...binding, forms: binding.forms.filter(id => formIds.has(id)) })) };
  }
  const order = [...new Set([...Object.keys(vocabulary.states), ...routes.keys()])];
  const waiting = Object.fromEntries(order.filter(id => routes.has(id)).map(id => [id, routes.get(id)!]));
  // Legacy lowering includes dormant rule positions outside a flow's graph.
  for (const rule of rules) for (const id of rule.when.status ?? []) waiting[id] ??= 'none';
  const machine: HostMachine = { rules, initial, waiting };
  const attention = Object.fromEntries(Object.keys(waiting).map(id => [id, 'human']));
  const aliases = new Map<string, string>();
  const forms: RecordCatalog['forms'][number][] = [];
  for (const form of sourceCatalog.forms) {
    if (form.intent !== 'withdraw') {
      aliases.set(form.id, form.id);
      forms.push(form);
      continue;
    }
    // Form IDs are position-local in frozen catalogs. Host displays the same
    // action once; labels remain the established record-protocol vocabulary.
    const label = RECORD_CATALOG.forms.find(candidate => candidate.phase === form.phase && candidate.intent === form.intent)?.label ?? form.label;
    const same = forms.find(candidate => candidate.intent === form.intent && candidate.label === label &&
      JSON.stringify(candidate.authors) === JSON.stringify(form.authors));
    aliases.set(form.id, same?.id ?? form.id);
    if (!same) forms.push({ ...form, label });
  }
  const catalog: RecordCatalog = { ...sourceCatalog, forms,
    bindings: sourceCatalog.bindings.map(binding => ({ ...binding,
      forms: [...new Set(binding.forms.map(id => aliases.get(id) ?? id))] })) };
  return { machine, attention, catalog };
}

export function workflowHostVocabulary(snapshot: WorkflowSnapshot): HostVocabulary {
  const vocabulary = hostVocabulary(snapshot.roles.map(role => ({ id: role.id,
    host_label: ROLE_DATA.roles.find(candidate => candidate.id === role.id)?.host_label ?? role.name })));
  const withIds = (known: Record<string, string>, ids: string[]) => Object.fromEntries([
    ...Object.entries(known), ...ids.filter(id => !Object.hasOwn(known, id)).map(id => [id, id]),
  ]);
  vocabulary.flows = withIds(vocabulary.flows, Object.keys(snapshot.initial));
  vocabulary.states = withIds(vocabulary.states, Object.values(snapshot.states).flatMap(states => Object.keys(states)));
  return vocabulary;
}

export function renderWorkflowHostSkill(handwritten: string, snapshot: WorkflowSnapshot): string {
  const vocabulary = workflowHostVocabulary(snapshot);
  const { machine, attention, catalog } = hostProtocolInputs(snapshot, vocabulary, snapshot.flow);
  return renderHostSkill(handwritten, machine, vocabulary, attention, catalog);
}

export function renderBuiltinHostSkill(handwritten: string): string {
  const workflow = JSON.parse(readFileSync(machineFile('legacy'), 'utf8')) as LegacyWorkflowBaseline;
  const { machine, attention, catalog } = hostProtocolInputs(workflow);
  return renderHostSkill(handwritten, machine, HOST_VOCABULARY, attention, catalog);
}
