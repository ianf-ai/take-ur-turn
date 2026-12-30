import { workflowOf } from './workflow-catalog-context.js';
/** Candidate descriptions from catalog facts and the real ordered matcher. */
import type {
  CatalogForm, CatalogOutcome, CatalogRole, CatalogRule, CompiledCatalog, EnvelopeTemplate,
} from '../protocol/record-catalog.js';
import type { GuidanceAction, PublicationGuidance } from '../protocol/publication-guidance.js';
import type { Warning } from '../protocol/types.js';
import { matchFoldRuleIn } from './fold-rules.js';
import {
  boundForms, workForms, currentDelivery, assessmentSubject, formEnvelope, relationEffect,
  type RelationsCursor,
} from './record-relations.js';

type RoleGuidance = PublicationGuidance['by_role'][string];
interface ActionContext {
  compiled: CompiledCatalog;
  cursor: RelationsCursor;
  warnings: readonly Warning[];
  role: CatalogRole;
  group: RoleGuidance;
  guidance: PublicationGuidance;
  form: CatalogForm;
  envelope: EnvelopeTemplate;
  version: number;
  row: CatalogRule | undefined;
  outcome: CatalogOutcome | undefined;
}

function guidanceQuality(compiled: CompiledCatalog, diagnosticCount: number): PublicationGuidance['quality'] {
  if (compiled.quality === 'unavailable') return 'unavailable';
  return diagnosticCount ? 'partial' : 'complete';
}

function actionAvailability(reason: string | undefined, inputs: GuidanceAction['required_inputs']) {
  if (reason) return 'blocked' as const;
  return inputs.some(input => input.required === 'always' || input.required === 'form') ? 'needs_input' : 'ready';
}

function actionExplanation(
  form: CatalogForm,
  outcome: CatalogOutcome | undefined,
  references: GuidanceAction['references'],
  reason: string | undefined,
  nextStatus: string,
): string {
  const conclusion = outcome ? `（${outcome.value}：${outcome.meaning}）` : '';
  const versions = references.map(reference => `v${reference.version}`).join('、');
  const reasons = references.map(reference => reference.reason.replace(/[。；]+$/u, '')).join('；');
  const citation = references.length ? `，引用 ${versions}：${reasons}` : '';
  return `${form.label}${conclusion}${citation}；${reason ?? `补齐作者输入后发布，结果为 ${nextStatus}。`}`;
}

function appendAction(
  context: ActionContext,
  fields: Record<string, unknown>,
  references: GuidanceAction['references'],
  blocked?: string,
  target = '',
  repair?: GuidanceAction['repair'],
): void {
  const { compiled, cursor, warnings, role, group, guidance, form, envelope, row, outcome } = context;
  const fixes = warnings.filter(warning => !warning.correction?.exhausted)
    .flatMap(warning => warning.supportedFixes ?? []).filter(fix => fix.record.role === role.id);
  const exactFix = fixes.some(fix => fix.record.content_type === envelope.content_type &&
    (fix.record.ref_version === undefined || fix.record.ref_version === fields.ref_version));
  // A withdrawal may be the mechanical prerequisite for a supported
  // correction. Verify that path with the real matcher, not lint names
  // or natural-language instructions from a repair sheet.
  const prerequisite = form.phase === 'withdrawal' && fixes.some(fix => {
    const record = {
      version: context.version,
      role: role.id,
      content_type: fix.record.content_type,
      payload: { ...(fix.record.ref_version !== undefined ? { ref_version: fix.record.ref_version } : {}) },
    };
    const after = row?.to ?? cursor.status;
    const nextRow = matchFoldRuleIn(compiled.machine.rules, after, record, cursor.flow);
    return boundForms(compiled, nextRow, record).some(candidate => candidate.phase === 'response');
  });
  const gated = warnings.length > 0 && !role.human && !['supplement', 'ack'].includes(form.phase) &&
    !repair && !exactFix && !prerequisite;
  const reason = blocked ?? (gated ? '当前存在告警，普通工作交付须先按日志与修复单处置。' : undefined);
  const definitions = compiled.catalog.fields.filter(field => form.fields.includes(field.path) ||
    form.fields.some(path => field.path.startsWith(`${path}[]`)));
  for (const definition of definitions) guidance.field_definitions[definition.path] = structuredClone(definition);
  const inputs = definitions.filter(field => field.source === 'author' && !field.path.includes('[]'))
    .map(definition => ({
      path: definition.path,
      required: definition.required,
      definition: structuredClone(definition),
    }));
  const effect = relationEffect(row, cursor.status);
  const actionTarget = target || references.map(reference => reference.version).join(',');
  group.actions.push({
    id: `${role.id}:${form.id}:${outcome?.value ?? ''}:${actionTarget}`,
    intent: form.intent,
    form_id: form.id,
    label: form.label,
    phase: form.phase,
    availability: actionAvailability(reason, inputs),
    content_type: envelope.content_type,
    fields,
    references,
    required_inputs: inputs,
    effect,
    ...(repair ? { repair } : {}),
    explanation: actionExplanation(form, outcome, references, reason, effect.next_status),
  });
}

function assessmentBlock(
  compiled: CompiledCatalog,
  cursor: RelationsCursor,
  row: CatalogRule | undefined,
  routeGap: boolean,
  delivery: { version: number } | undefined,
): string | undefined {
  if (routeGap) {
    return `此结论在当前流程没有正常回应路由；显式发布会进入 ${row?.to ?? cursor.status} 并带 ${row?.warning ?? '诊断'}。`;
  }
  if (!delivery || (!workflowOf(compiled) && currentDelivery(cursor)!.review_versions.length)) {
    return '当前没有可明确引用的未审有效交付，请检查完整日志。';
  }
  return undefined;
}

function ordinaryReferences(
  form: CatalogForm,
  cursor: RelationsCursor,
  delivery: ReturnType<typeof currentDelivery>,
): GuidanceAction['references'] {
  if (form.reference.required && delivery) {
    return [{ version: delivery.version, reason: `收回当前交付 v${delivery.version}，实际触发返工。` }];
  }
  if (form.phase === 'decision' && cursor.position_source_version) {
    return [{
      version: cursor.position_source_version,
      reason: `当前任务位置由 v${cursor.position_source_version} 形成，决定针对该位置；这不是人工授权证据。`,
    }];
  }
  return [];
}

export function publicationGuidance(
  compiled: CompiledCatalog,
  cursor: RelationsCursor,
  warnings: readonly Warning[] = [],
): PublicationGuidance {
  const workflow = workflowOf(compiled);
  const diagnostics = [
    ...compiled.diagnostics.map(diagnostic => ({ code: diagnostic.code, explanation: diagnostic.message })),
    ...cursor.diagnostics,
  ];
  const guidance: PublicationGuidance = {
    schema_version: 1,
    catalog_version: compiled.catalog_version,
    basis_version: cursor.basis_version,
    scope: 'task',
    quality: guidanceQuality(compiled, diagnostics.filter(diagnostic => diagnostic.code !== 'REFERENCE_COMPLETED').length),
    by_role: {},
    unresolved_returns: structuredClone(cursor.unresolved_returns),
    field_definitions: {},
    diagnostics: structuredClone(diagnostics),
    messages: ['指引描述协作动作，不授予人工权限；Hub 仍接收显式发布，结构化回应不等于问题已解决。'],
  };
  const delivery = currentDelivery(cursor);
  for (const role of compiled.catalog.roles) {
    const group: RoleGuidance = {
      actions: [],
      pending_returns: structuredClone(cursor.obligations.filter(obligation =>
        obligation.recipient_role === role.id && obligation.response_version === undefined)),
      messages: [],
    };
    guidance.by_role[role.id] = group;
    if (compiled.quality === 'unavailable') {
      group.messages.push('目录不可用，请按完整日志与显式发布方式处理。');
      continue;
    }
    const availableForms = compiled.catalog.forms.filter(form => {
      if (!form.authors.includes(role.id)) return false;
      const position = workflow?.catalog.form_positions[form.id];
      return !position || position.flow === cursor.flow && position.position === cursor.status;
    });
    for (const form of workForms(compiled, cursor, availableForms)) {
      const envelope = formEnvelope(compiled, form);
      const set = compiled.catalog.outcomes.find(candidate => candidate.id === form.outcome_set);
      const outcomes = set
        ? set.outcomes.filter(outcome => !form.outcome_values || form.outcome_values.includes(outcome.value))
        : [undefined];
      for (const outcome of outcomes) {
        const baseFields = { ...envelope.constants, ...(outcome && set ? { [set.field]: outcome.value } : {}) };
        const candidate = {
          version: cursor.basis_version + 1,
          role: role.id,
          content_type: envelope.content_type,
          payload: baseFields,
        };
        const row = matchFoldRuleIn(compiled.machine.rules, cursor.status, candidate, cursor.flow);
        const matches = boundForms(compiled, row, candidate).some(candidate => candidate.id === form.id);
        const gap = compiled.diagnostics.find(diagnostic => diagnostic.code === 'OUTCOME_ROUTE_GAP' &&
          diagnostic.flow === cursor.flow && diagnostic.status === cursor.status &&
          diagnostic.form_id === form.id && diagnostic.outcome === outcome?.value);
        if (!matches && !gap) continue;
        // Ending work does not remove matching administrative closure or
        // supported note corrections. Repairs remain constrained below.
        const endAction = matches && form.phase === 'decision' && outcome?.effect === 'end';
        if (cursor.ended && !['supplement', 'ack', 'repair'].includes(form.phase) && !endAction) continue;
        const ownReturns = cursor.obligations.filter(obligation =>
          obligation.recipient_role === role.id && obligation.response_version === undefined);
        if (form.phase === 'initial' && ownReturns.length) continue;
        const context: ActionContext = {
          compiled, cursor, warnings, role, group, guidance, form, envelope, version: candidate.version, row, outcome,
        };
        if (form.phase === 'response') {
          const targets = ownReturns.filter(obligation => obligation.response_family === form.family);
          for (const target of targets) {
            appendAction(context, { ...baseFields, ref_version: target.source_version }, [
              { version: target.source_version, reason: target.explanation },
            ], target.disposition !== 'pending' ? target.explanation : undefined, target.id);
          }
          continue;
        }
        if (form.reference.target === 'delivery') {
          const subject = assessmentSubject(compiled, cursor);
          const references = subject
            ? [{ version: subject.version, reason: `当前有效交付 v${subject.version}，作为本次评审对象。` }]
            : [];
          appendAction(context, { ...baseFields, ...(subject ? { ref_version: subject.version } : {}) }, references,
            assessmentBlock(compiled, cursor, row, !!gap, subject));
          continue;
        }
        if (form.phase === 'repair') {
          for (const warning of warnings) {
            for (const fix of warning.supportedFixes ?? []) {
              if (warning.correction?.exhausted || fix.record.role !== role.id ||
                  fix.record.content_type !== envelope.content_type) continue;
              const ref = fix.record.ref_version ?? warning.version;
              appendAction(context, { ...baseFields, ref_version: ref }, [{ version: ref, reason: fix.instruction }],
                undefined, `${warning.code}:${ref}:${fix.field}`,
                { code: warning.code, version: warning.version, field: fix.field });
            }
          }
          continue;
        }
        const refs = ordinaryReferences(form, cursor, delivery);
        const fields = {
          ...baseFields,
          ...(form.reference.required && refs.length ? { ref_version: refs[0]!.version } : {}),
        };
        appendAction(context, fields, refs, form.reference.required && !delivery ? '没有唯一有效交付可供引用。' : undefined);
      }
    }
    const executable = group.actions.some(action => action.availability !== 'blocked' &&
      !['supplement', 'ack', 'reference'].includes(action.phase));
    if (!executable) {
      group.messages.push('本轮没有可执行的工作交付；可查看完整日志或补充说明，空动作不表示禁止显式发布。');
    }
    if (role.human) group.messages.push('人工动作必须有可追溯的人类授权；角色标签不是授权。');
    if (cursor.ended) group.messages.push('任务已结束；未回应项仅保留审计，不再要求继续交付。');
    for (const item of cursor.unresolved_returns) group.messages.push(item.explanation);
  }
  return guidance;
}

export function projectGuidance(compiled: CompiledCatalog, basisVersion: number): PublicationGuidance {
  return {
    schema_version: 1,
    catalog_version: compiled.catalog_version,
    basis_version: basisVersion,
    scope: 'project',
    quality: 'not_applicable',
    by_role: {},
    unresolved_returns: [],
    field_definitions: {},
    diagnostics: [],
    messages: ['project 是跨任务记忆流，不提供任务位置或回应动作。'],
  };
}
