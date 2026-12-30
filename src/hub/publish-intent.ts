/** Pure opt-in construction. Business vocabulary belongs to catalog data. */
import type { CompiledCatalog, CatalogField } from '../protocol/record-catalog.js';
import type { GuidanceAction } from '../protocol/publication-guidance.js';
import { IntentError, type IntentFailure, type PublishIntentInput, type ResolvedIntent } from '../protocol/publish-intent.js';
import type { Warning } from '../protocol/types.js';
import { publicationGuidance } from './publication-guidance.js';
import { boundForms, formEnvelope, relationEffect, type RelationsCursor } from './record-relations.js';
import { matchFoldRuleIn } from './fold-rules.js';
import { isPlaceholder } from '../protocol/task-spec.js';

export interface IntentSnapshot { relations: RelationsCursor; warnings: readonly Warning[] }
export interface IntentResolution {
  input: { role: string; content_type: string; payload: { summary: string; body: string; [key: string]: unknown }; agent?: string; model?: string };
  resolved: ResolvedIntent;
}
const nonempty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const keyOf = (f: CatalogField) => f.path.slice(f.path.indexOf('.') + 1);

export function resolveIntent(compiled: CompiledCatalog, snapshot: IntentSnapshot, request: PublishIntentInput): IntentResolution {
  const { relations: cursor, warnings } = snapshot;
  const guidance = publicationGuidance(compiled, cursor, warnings);
  const candidates = typeof request?.role === 'string' ? guidance.by_role[request.role]?.actions ?? [] : [];
  const fail = (code: IntentFailure['code'], reason: string, extra: Partial<IntentFailure> = {}): never => {
    throw new IntentError({ code, reason, observed_version: cursor.basis_version, catalog_version: compiled.catalog_version, candidates: structuredClone(candidates), ...extra });
  };
  const missing = (compiled.catalog.intent_parameters ?? []).filter(p => {
    const value = request?.[p.name as keyof PublishIntentInput];
    return p.required && (value === undefined || (p.shape === 'string' && typeof value === 'string' && !nonempty(value)));
  }).map(p => p.name);
  if (missing.length) fail('MISSING_INPUTS', '缺少意图请求输入；请携带上次 read 的版本。', { field: missing[0]!, missing_inputs: missing });
  for (const p of compiled.catalog.intent_parameters ?? []) {
    const value = request[p.name as keyof PublishIntentInput];
    if (value === undefined) continue;
    const valid = p.shape === 'string' ? nonempty(value) : p.shape === 'integer' ? Number.isInteger(value) && (value as number) >= 0 :
      p.shape === 'string-array' ? Array.isArray(value) && value.every(nonempty) : typeof value === 'object' && value !== null && !Array.isArray(value);
    if (!valid) fail('INPUT_CONFLICT', `请求字段 ${p.name} 的形状无效。`, { field: p.name });
  }
  const allowedRequest = new Set(compiled.catalog.intent_parameters?.map(p => p.name));
  for (const key of Object.keys(request)) if (!allowedRequest.has(key)) fail('INPUT_CONFLICT', `未知或机械请求字段 ${key}。`, { field: key });
  if (request.expected_version !== cursor.basis_version) fail('VERSION_CONFLICT', '任务已变化，请重新 read；不会自动换引用。', { field: 'expected_version' });
  if (request.catalog_version !== compiled.catalog_version) fail('CATALOG_CONFLICT', '目录已变化，请重新 read。', { field: 'catalog_version' });
  if (guidance.quality === 'unavailable') fail('NOT_APPLICABLE', '目录或关系投影不可用，请读取完整日志并使用显式发布。');
  if (!compiled.catalog.forms.some(f => f.intent === request.intent) && !candidates.some(a => a.intent === request.intent)) fail('UNKNOWN_INTENT', `未知意图 ${request.intent}。`, { field: 'intent' });
  let actions = candidates.filter(a => a.intent === request.intent);
  if (!actions.length) fail('NOT_APPLICABLE', '该角色在当前位置没有此意图的动作。', { field: 'intent' });
  const forms = actions.map(a => compiled.catalog.forms.find(f => f.id === a.form_id)!);
  const outcomeSets = forms.map(f => compiled.catalog.outcomes.find(s => s.id === f.outcome_set)).filter(s => s !== undefined);
  if (outcomeSets.length && !nonempty(request.outcome)) fail('MISSING_INPUTS', '此动作须由作者选择真实结论。', { field: 'outcome', missing_inputs: ['outcome'] });
  if (request.outcome !== undefined) {
    actions = actions.filter(a => {
      const form = compiled.catalog.forms.find(f => f.id === a.form_id)!;
      const set = compiled.catalog.outcomes.find(s => s.id === form.outcome_set);
      return set && a.fields[set.field] === request.outcome;
    });
    if (!actions.length) fail('INPUT_CONFLICT', '该意图没有此结论；不会替换为另一结论。', { field: 'outcome' });
  }
  const matchesTarget = (a: GuidanceAction, id: string) => a.id === id || cursor.obligations.some(o => o.id === id && o.recipient_role === request.role &&
    o.source_version === a.fields.ref_version && compiled.catalog.forms.some(f => f.id === a.form_id && f.phase === 'response' && f.family === o.response_family));
  if (request.targets !== undefined) {
    if (!Array.isArray(request.targets) || !request.targets.length || request.targets.some(t => !nonempty(t)) || new Set(request.targets).size !== request.targets.length)
      fail('INVALID_TARGET', 'targets 须为非空、无重复的目标 id 数组。', { field: 'targets' });
    for (const target of request.targets) if (!actions.some(a => matchesTarget(a, target))) fail('INVALID_TARGET', '目标不属于当前意图候选。', { field: 'targets', target });
    actions = actions.filter(a => request.targets!.some(t => matchesTarget(a, t)));
  } else if (actions.length > 1) fail('AMBIGUOUS_TARGET', '存在多个候选，请显式选择 targets。', { field: 'targets' });
  if (actions.some(a => a.availability === 'blocked')) fail('NOT_APPLICABLE', actions.filter(a => a.availability === 'blocked').map(a => a.explanation).join('\n'), { field: 'intent' });
  const first = actions[0]!;
  const form = compiled.catalog.forms.find(f => f.id === first.form_id)!;
  if (actions.some(a => a.form_id !== first.form_id || JSON.stringify({ ...a.fields, ref_version: null }) !== JSON.stringify({ ...first.fields, ref_version: null })))
    fail('AMBIGUOUS_TARGET', '目标需要不同记录形式，不能合并发布。', { field: 'targets' });
  const versions = [...new Set(actions.flatMap(a => typeof a.fields.ref_version === 'number' ? [a.fields.ref_version] : []))];
  let primary = first;
  if (request.primary_target !== undefined) {
    const matches = actions.filter(a => matchesTarget(a, request.primary_target!));
    if (matches.length !== 1 || (request.targets && !request.targets.includes(request.primary_target))) fail('INVALID_TARGET', 'primary_target 必须唯一指向已选目标。', { field: 'primary_target', target: request.primary_target });
    primary = matches[0]!;
  } else if (versions.length > 1) fail('AMBIGUOUS_TARGET', '多来源回应须明确 primary_target。', { field: 'primary_target' });
  const definitions = compiled.catalog.fields.filter(f => form.fields.includes(f.path) && !f.path.includes('[]') && f.source === 'author');
  const allowed = new Map(definitions.map(f => [keyOf(f), f]));
  for (const key of Object.keys(request.fields)) if (!allowed.has(key)) fail('INPUT_CONFLICT', `不接受作者字段 ${key}；机械字段由机器填写。`, { field: `fields.${key}` });
  const missingInputs: string[] = [];
  const invalid: string[] = [];
  const changed = form.code_evidence ? request.fields[form.code_evidence.changed] : undefined;
  if (form.code_evidence && typeof changed !== 'boolean') missingInputs.push(`fields.${form.code_evidence.changed}`);
  for (const definition of definitions) {
    const key = keyOf(definition), value = request.fields[key];
    const required = ['always', 'form'].includes(definition.required) || (definition.required === 'code-change' && changed === true);
    if (value === undefined) { if (required) missingInputs.push(`fields.${key}`); continue; }
    const valid = ['nonempty-string', 'nonempty-markdown', 'non-placeholder-string'].includes(definition.shape) ? nonempty(value) && !isPlaceholder(value) :
      definition.shape === 'boolean' ? typeof value === 'boolean' : definition.shape === 'string-array' ?
        Array.isArray(value) && value.every(item => nonempty(item) && !isPlaceholder(item)) && (!required || value.length > 0) : true;
    if (!valid) invalid.push(`fields.${key}`);
  }
  if (form.code_evidence && changed === false) {
    const reason = request.fields[form.code_evidence.reason];
    if (!nonempty(reason)) missingInputs.push(`fields.${form.code_evidence.reason}`);
    else if (!missingInputs.length && !invalid.length && nonempty(request.fields.body) && !request.fields.body.includes(reason)) fail('INPUT_CONFLICT', '无代码改动原因须在正文中原文说明。', { field: `fields.${form.code_evidence.reason}` });
    if (!missingInputs.length && !invalid.length && definitions.some(f => f.required === 'code-change' && Array.isArray(request.fields[keyOf(f)]) && (request.fields[keyOf(f)] as unknown[]).length))
      fail('INPUT_CONFLICT', '无代码改动声明与提交证据冲突。', { field: 'fields' });
  }
  if (missingInputs.length || invalid.length) fail('MISSING_INPUTS', '缺少或无效的作者输入；不能生成占位证据。', { field: [...missingInputs, ...invalid][0]!, missing_inputs: [...missingInputs, ...invalid] });
  const payload = structuredClone(primary.fields);
  for (const definition of definitions) if (definition.path.startsWith('payload.') && Object.hasOwn(request.fields, keyOf(definition)))
    Object.defineProperty(payload, keyOf(definition), { value: structuredClone(request.fields[keyOf(definition)]), enumerable: true, writable: true, configurable: true });
  const rest = versions.filter(v => v !== payload.ref_version);
  if (rest.length) payload.response_refs = rest;
  const record = { role: request.role, content_type: formEnvelope(compiled, form).content_type, payload, version: cursor.basis_version + 1 };
  const row = matchFoldRuleIn(compiled.machine.rules, cursor.status, record, cursor.flow);
  if (!boundForms(compiled, row, record).some(f => f.id === form.id) || JSON.stringify(relationEffect(row, cursor.status)) !== JSON.stringify(primary.effect))
    fail('INPUT_CONFLICT', '作者输入改变了所选动作的正常形式或效果。', { field: 'fields' });
  for (const version of versions) if (cursor.sources[version]?.count !== 1 || version >= record.version)
    fail('RELATION_UNKNOWN', '目标引用不是唯一且更早的记录。', { target: String(version) });
  return { input: { role: request.role, content_type: record.content_type, payload: payload as IntentResolution['input']['payload'],
    ...(request.agent !== undefined ? { agent: request.agent } : {}), ...(request.model !== undefined ? { model: request.model } : {}) },
    resolved: { form_id: form.id, content_type: record.content_type, ...(typeof payload.ref_version === 'number' ? { ref_version: payload.ref_version } : {}),
      ...(rest.length ? { response_refs: rest } : {}), targets: actions.map(a => a.id), catalog_version: compiled.catalog_version } };
}
