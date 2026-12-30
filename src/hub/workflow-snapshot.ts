/** Store-owned workflow loading. Runtime readers use frozen data only. */
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { DEFAULT_FLOW, machineFile } from './builtin-machine.js';
import type { TaskCatalog } from './workflow-catalog-context.js';
import type { LegacyWorkflowBaseline, WorkflowSnapshot } from '../protocol/workflow.js';
import { ErrorCode } from '../protocol/types.js';
import { compile as compileWorkflow } from './workflow-compiler.js';
import { validateWorkflow } from './workflow-validation.js';
import { RECORD_CATALOG } from './intent-catalog-data.js';
import { FOLD_RULES, INITIAL_STATUS } from './fold-rules.js';
import { StoreError } from './store/error.js';

export const DEVELOPMENT_SOURCE = machineFile('workflow');
const LEGACY_SOURCE = machineFile('legacy');

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).sort(([left], [right]) => {
      if (left < right) return -1;
      if (left > right) return 1;
      return 0;
    });
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function snapshotDigest(value: Omit<WorkflowSnapshot, 'digest'>): string {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

async function readSource(source: string): Promise<string> {
  try {
    return await readFile(source, 'utf8');
  } catch (error) {
    throw new StoreError(
      ErrorCode.VALIDATION_ERROR,
      JSON.stringify({
        path: source,
        reason: (error as Error).message,
      })
    );
  }
}

function workflowSource(root: string, workflow: { path: string } | undefined, legacy: boolean): string {
  if (legacy) return LEGACY_SOURCE;
  if (workflow) return path.resolve(path.dirname(path.resolve(root)), workflow.path);
  return DEVELOPMENT_SOURCE;
}

function validateLegacyBaseline(baseline: LegacyWorkflowBaseline): void {
  if (baseline.workflow_protocol_version !== 1 ||
    canonical(baseline.rules) !== canonical(FOLD_RULES) ||
    canonical(baseline.initial) !== canonical(INITIAL_STATUS)) {
    throw new Error('packaged legacy baseline does not match the fixed pre-switch policy');
  }
}

const compilations = new Map<string, ReturnType<typeof compileWorkflow>>();

function compiledDeclaration(declaration: WorkflowSnapshot['declaration'], baseline?: LegacyWorkflowBaseline) {
  const key = canonical(declaration);
  let compiled = baseline ?? compilations.get(key);
  if (!compiled) {
    compiled = compileWorkflow(declaration);
    if (compilations.size >= 32) {
      const oldestKey = compilations.keys().next().value!;
      compilations.delete(oldestKey);
    }
    compilations.set(key, compiled);
  }
  return compiled;
}

async function loadRoles(declaration: WorkflowSnapshot['declaration'], source: string) {
  // Deduplicate shared paths: each required file is read exactly once.
  const bodies = new Map<string, Promise<string>>();
  return Promise.all(declaration.roles.map(async role => {
    const skill_source = path.resolve(path.dirname(source), role.skill);
    let body = bodies.get(skill_source);
    if (!body) {
      body = readSource(skill_source);
      bodies.set(skill_source, body);
    }
    return { ...role, skill_source, skill_body: await body };
  }));
}

function snapshotRecordCatalog(compiled: ReturnType<typeof compiledDeclaration>) {
  // Constructor metadata belongs to the record protocol, not the user's
  // graph. Freeze it with the compiled actions rather than reading a mutable
  // package catalog when resolving an existing task's publication intent.
  const additionalFields = RECORD_CATALOG.fields.filter(field =>
    field.path.includes('[]') &&
    !compiled.catalog.fields.some(own => own.path === field.path));
  const forms = compiled.catalog.forms.map(form => {
    const label = RECORD_CATALOG.forms.find(candidate =>
      candidate.phase === form.phase && candidate.family === form.family &&
      candidate.intent === form.intent
    )?.label ??
      form.label;
    if (!form.code_evidence) return { ...form, label };
    return {
      ...form,
      label,
      fields: [...new Set([...form.fields, 'input.code_changed', 'input.no_code_reason'])],
      code_evidence: { changed: 'code_changed', reason: 'no_code_reason' },
    };
  });
  return {
    ...compiled.catalog,
    fields: [...compiled.catalog.fields, ...additionalFields],
    intent_parameters: RECORD_CATALOG.intent_parameters!,
    forms,
  };
}

export async function loadWorkflowSnapshot(
  root: string,
  workflow: { path: string } | undefined,
  flow?: string,
  legacy = false,
): Promise<WorkflowSnapshot> {
  if (workflow !== undefined &&
    (!workflow || typeof workflow !== 'object' || Array.isArray(workflow) ||
      typeof workflow.path !== 'string' ||
      !workflow.path.trim())) {
    throw new StoreError(ErrorCode.VALIDATION_ERROR, 'workflow.path must be a non-empty path');
  }
  if (workflow && !flow) {
    throw new StoreError(
      ErrorCode.VALIDATION_ERROR,
      JSON.stringify({
        path: workflow.path,
        reason: 'custom workflow requires explicit flow',
      })
    );
  }
  const source = workflowSource(root, workflow, legacy);
  try {
    const input: unknown = JSON.parse(await readSource(source));
    const baseline = legacy ? input as LegacyWorkflowBaseline : undefined;
    if (baseline) validateLegacyBaseline(baseline);
    const declaration = baseline ? baseline.declaration : validateWorkflow(input).declaration;
    const compiled = compiledDeclaration(declaration, baseline);
    const selected = flow ?? DEFAULT_FLOW;
    if (!Object.hasOwn(compiled.initial, selected)) throw new Error(`unknown flow ${selected}`);
    const roles = await loadRoles(declaration, source);
    const catalog = snapshotRecordCatalog(compiled);
    const data = {
      workflow_protocol_version: 1 as const,
      id: declaration.id,
      flow: selected,
      declaration,
      rules: compiled.rules,
      initial: compiled.initial,
      states: compiled.states,
      catalog,
      ruleEffects: compiled.ruleEffects,
      roles,
      source,
    };
    return structuredClone({ ...data, digest: snapshotDigest(data) });
  } catch (error) {
    throw new StoreError(
      ErrorCode.VALIDATION_ERROR,
      JSON.stringify({
        path: source,
        diagnostics: (error as { diagnostics?: unknown }).diagnostics,
        reason: (error as Error).message,
      })
    );
  }
}

export function validateSnapshot(value: unknown): WorkflowSnapshot {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
    const { digest, ...data } = value as WorkflowSnapshot;
    if (data.workflow_protocol_version !== 1 || typeof digest !== 'string' ||
      snapshotDigest(data) !== digest ||
      !data.roles.length ||
      !data.states[data.flow]?.[data.initial[data.flow]!]) {
      throw new Error('invalid digest or workflow shape');
    }
    return value as WorkflowSnapshot;
  } catch (error) {
    throw new StoreError(ErrorCode.VALIDATION_ERROR, `workflow_snapshot invalid: ${(error as Error).message}`);
  }
}

export function requireSnapshot(meta: { workflow_snapshot?: WorkflowSnapshot }): WorkflowSnapshot {
  if (!meta.workflow_snapshot) {
    throw new StoreError(
      ErrorCode.VALIDATION_ERROR,
      'workflow_snapshot missing; run tut workflow freeze-existing before resuming this task'
    );
  }
  return validateSnapshot(meta.workflow_snapshot);
}

const catalogs = new WeakMap<WorkflowSnapshot, TaskCatalog>();

export function snapshotCatalog(snapshot: WorkflowSnapshot): TaskCatalog {
  let result = catalogs.get(snapshot);
  if (!result) {
    const flow = snapshot.flow;
    // Select the flow BEFORE catalog analysis: equal position IDs across flows
    // need not have equal waiting roles. No global name-based waiting map.
    const rules = snapshot.rules.filter(rule => !rule.when.flow || rule.when.flow.includes(flow));
    const states = snapshot.states[flow]!;
    const waiting = Object.fromEntries(Object.entries(states).map(([id, state]) => [id, state.waiting_for]));
    // A dormant legacy lowering row can mention unreachable positions.
    for (const rule of rules) {
      for (const status of rule.when.status ?? []) waiting[status] ??= 'none';
    }
    const forms = snapshot.catalog.forms.filter(form => {
      const position = snapshot.catalog.form_positions[form.id];
      return !position || position.flow === flow;
    });
    const formIds = new Set(forms.map(form => form.id));
    const bindings = snapshot.catalog.bindings
      .filter(binding => rules.some(rule => rule.id === binding.rule_id))
      .map(binding => ({ ...binding, forms: binding.forms.filter(id => formIds.has(id)) }));
    const input = { ...snapshot.catalog, forms, bindings };
    // The workflow compiler already validates the graph, authors, normal actions and every
    // envelope. The older generic catalog auditor cannot model position-local
    // human outcomes or dormant rows; do not reinterpret certified frozen data.
    result = {
      workflow: snapshot,
      catalog: input,
      machine: { rules, initial: { [flow]: snapshot.initial[flow]! }, waiting },
      catalog_version: createHash('sha256').update(snapshot.digest + ':' + flow).digest('hex'),
      reachable: { [flow]: Object.keys(states) },
      diagnostics: [],
      quality: 'complete',
    };
    catalogs.set(snapshot, result);
  }
  return result;
}
