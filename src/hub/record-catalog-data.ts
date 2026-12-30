import { ROLE_DATA, WORKER_ROLES, getRole, formRole } from './role-catalog.js';
/** Built-in protocol facts. This is data, not a second transition table. */
import type { RecordCatalog } from '../protocol/record-catalog.js';
import { REVIEW_OUTCOMES, DECISION_OUTCOMES } from '../protocol/record-vocabulary.js';
import { EXIT_ITEM_VERDICTS } from '../protocol/types.js';
import { authorsForBinding } from './catalog-authors.js';

const common = ['payload.summary', 'payload.body'];
const reference = 'payload.ref_version';
const catalog = {
  roles: [
    ...WORKER_ROLES.map(id => ({ id, label: getRole(id)!.label!, waiting_for: `agent:${id}`, human: false })),
    { id: 'human', label: '人工操作者', waiting_for: 'human', human: true },
  ],
  fields: [
    { path: 'payload.summary', shape: 'nonempty-string', meaning: '一句话摘要，供读者、列表和通知使用', source: 'author', required: 'always' },
    { path: 'payload.body', shape: 'nonempty-markdown', meaning: '完整判断、推理和真实证据；不能生成占位正文', source: 'author', required: 'always' },
    { path: reference, shape: 'earlier-version', meaning: '主要所指记录：受审交付、被回应的打回或诊断来源', source: 'machine', required: 'form' },
    { path: 'payload.commits', shape: 'string-array', meaning: '本次已提交的真实改动；权威文件清单和差异从 git show 获取，无代码改动须在正文解释', source: 'author', required: 'code-change' },
    { path: 'payload.verdict', shape: 'outcome', meaning: '作者的真实整体评审结论，独立驱动派生，不从逐项判定聚合', source: 'selection', required: 'form' },
    { path: 'payload.decision', shape: 'outcome', meaning: '人工选择；角色标记不证明获人工授权', source: 'selection', required: 'form' },
    { path: 'payload.ack', shape: 'boolean', meaning: '清此前可清告警，不核销回应义务', source: 'machine', required: 'form' },
    { path: 'payload.exit_conditions', shape: 'json', meaning: '可选规范判定数组；兼容保存任意 JSON，存在时不回退正文。id 按 description 有效验收序列从 1 开始，evidence 为非占位的真实核验结果，扩展键保留', source: 'author', required: 'optional' },
    { path: 'payload.exit_conditions[].id', shape: 'positive-integer', meaning: '有效验收序列中从 1 开始的条号', source: 'author', required: 'form' },
    { path: 'payload.exit_conditions[].verdict', shape: 'enum', meaning: '逐条判定，与整体结论独立', source: 'author', required: 'form', values: EXIT_ITEM_VERDICTS },
    { path: 'payload.exit_conditions[].evidence', shape: 'non-placeholder-string', meaning: '真实核验结果、引用及获批延后的人工拍板依据', source: 'author', required: 'form' },
  ],
  outcomes: [
    { id: 'assessment', field: 'verdict', outcomes: REVIEW_OUTCOMES },
    { id: 'human-choice', field: 'decision', outcomes: DECISION_OUTCOMES },
  ],
  envelopes: [
    { id: 'proposal-envelope', content_type: 'design', constants: {} },
    { id: 'implementation-envelope', content_type: 'code_changes', constants: {} },
    { id: 'response-envelope', content_type: 'revision', constants: {} },
    { id: 'assessment-envelope', content_type: 'review', constants: {} },
    { id: 'note-envelope', content_type: 'note', constants: {} },
    { id: 'withdrawal-envelope', content_type: 'note', constants: { ack: false } },
    { id: 'ack-envelope', content_type: 'note', constants: { ack: true } },
    { id: 'decision-envelope', content_type: 'decision', constants: {} },
  ],
  // Identifiers point to handwritten creative templates; no runtime skill parsing.
  body_templates: [] as string[],
  forms: [
    { id: 'proposal-initial', label: '方案首交', authors: [formRole('proposal-initial').id], family: 'proposal', phase: 'initial', intent: 'deliver', envelope: 'proposal-envelope', body_template: formRole('proposal-initial').forms['proposal-initial']!, fields: common, reference: { target: 'none', required: false } },
    { id: 'proposal-response', label: '方案回应', authors: [formRole('proposal-response').id], family: 'proposal', phase: 'response', intent: 'respond', envelope: 'proposal-envelope', body_template: formRole('proposal-response').forms['proposal-response']!, fields: [...common, reference], reference: { target: 'return', required: true } },
    { id: 'proposal-reference', label: '参考方案', authors: [formRole('proposal-reference').id], family: 'proposal', phase: 'reference', intent: 'reference', envelope: 'proposal-envelope', body_template: formRole('proposal-reference').forms['proposal-reference']!, fields: common, reference: { target: 'none', required: false } },
    { id: 'implementation-initial', label: '实现首交', authors: [formRole('implementation-initial').id], family: 'implementation', phase: 'initial', intent: 'deliver', envelope: 'implementation-envelope', body_template: formRole('implementation-initial').forms['implementation-initial']!, fields: [...common, 'payload.commits'], reference: { target: 'none', required: false } },
    { id: 'implementation-response', label: '实现回应', authors: [formRole('implementation-response').id], family: 'implementation', phase: 'response', intent: 'respond', envelope: 'response-envelope', body_template: formRole('implementation-response').forms['implementation-response']!, fields: [...common, reference, 'payload.commits'], reference: { target: 'return', required: true } },
    { id: 'assessment', label: '评审', authors: [formRole('assessment').id], family: 'assessment', phase: 'evaluation', intent: 'evaluate', envelope: 'assessment-envelope', body_template: formRole('assessment').forms['assessment']!, fields: [...common, reference, 'payload.verdict', 'payload.exit_conditions'], reference: { target: 'delivery', required: true }, outcome_set: 'assessment' },
    { id: 'supplement', label: '补充说明', authors: [...WORKER_ROLES, 'human'], family: 'note', phase: 'supplement', intent: 'explain', envelope: 'note-envelope', body_template: 'common.note', fields: common, reference: { target: 'none', required: false } },
    { id: 'withdrawal', label: '收回交付', authors: [formRole('withdrawal').id], family: 'implementation', phase: 'withdrawal', intent: 'withdraw', envelope: 'withdrawal-envelope', body_template: formRole('withdrawal').forms['withdrawal']!, fields: [...common, reference], reference: { target: 'source', required: true } },
    { id: 'diagnostic-repair', label: '诊断补充', authors: [...WORKER_ROLES, 'human'], family: 'note', phase: 'repair', intent: 'repair', envelope: 'note-envelope', body_template: 'common.note', fields: [...common, reference, 'payload.exit_conditions'], reference: { target: 'source', required: true } },
    { id: 'acknowledge', label: '确认告警', authors: ['human'], family: 'note', phase: 'ack', intent: 'acknowledge', envelope: 'ack-envelope', body_template: 'common.note', fields: [...common, 'payload.ack'], reference: { target: 'none', required: false } },
    { id: 'human-decision', label: '人工决定', authors: ['human'], family: 'decision', phase: 'decision', intent: 'decide', envelope: 'decision-envelope', body_template: 'human.decision', fields: [...common, 'payload.decision'], reference: { target: 'none', required: false }, outcome_set: 'human-choice', outcome_values: ['approve', 'reject'] },
    { id: 'human-close', label: '结束任务', authors: ['human'], family: 'decision', phase: 'decision', intent: 'close', envelope: 'decision-envelope', body_template: 'human.decision', fields: [...common, 'payload.decision'], reference: { target: 'none', required: false }, outcome_set: 'human-choice', outcome_values: ['close'] },
  ],
  bindings: [
    { rule_id: ROLE_DATA.rule_refs.withdrawal!, kind: 'normal', forms: ['withdrawal'], lifecycle: ['withdrawal', 'return'] },
    { rule_id: 'ack-note', kind: 'normal', forms: ['acknowledge'], lifecycle: ['clear-warnings'] },
    { rule_id: 'ordinary-note', kind: 'normal', forms: ['supplement', 'diagnostic-repair'], lifecycle: ['supplement'] },
    { rule_id: 'close', kind: 'normal', forms: ['human-close'], lifecycle: ['end', 'clear-warnings'] },
    { rule_id: 'closed-absorb', kind: 'diagnostic', forms: [], lifecycle: [] },
    { rule_id: 'design-review', kind: 'normal', forms: ['proposal-initial', 'proposal-response'], lifecycle: ['delivery'] },
    { rule_id: 'design-implement', kind: 'normal', forms: ['proposal-initial', 'proposal-response'], lifecycle: ['delivery'] },
    { rule_id: 'reference-design', kind: 'normal', forms: ['proposal-reference'], lifecycle: ['reference'] },
    { rule_id: 'code-review', kind: 'normal', forms: ['implementation-initial'], lifecycle: ['delivery'] },
    { rule_id: 'solo-code-approval', kind: 'normal', forms: ['implementation-initial'], lifecycle: ['delivery'] },
    { rule_id: 'review-approval', kind: 'normal', forms: ['assessment'], lifecycle: ['evaluation'] },
    { rule_id: 'review-fail-code', kind: 'normal', forms: ['assessment'], lifecycle: ['evaluation', 'return'] },
    { rule_id: 'review-fail-design', kind: 'normal', forms: ['assessment'], lifecycle: ['evaluation', 'return'] },
    { rule_id: 'review-human-gate', kind: 'diagnostic', forms: [], lifecycle: [] },
    { rule_id: 'invalid-review', kind: 'diagnostic', forms: [], lifecycle: [] },
    { rule_id: 'revision-review', kind: 'normal', forms: ['implementation-response'], lifecycle: ['delivery'] },
    { rule_id: 'full-initial-revision', kind: 'normal', forms: ['implementation-response'], lifecycle: ['delivery'] },
    { rule_id: 'solo-revision-approval', kind: 'normal', forms: ['implementation-response'], lifecycle: ['delivery'] },
    { rule_id: 'approve', kind: 'normal', forms: ['human-decision'], lifecycle: ['end'] },
    { rule_id: 'reject-revise', kind: 'normal', forms: ['human-decision'], lifecycle: ['return'] },
    { rule_id: 'reject-redesign', kind: 'normal', forms: ['human-decision'], lifecycle: ['return'] },
    { rule_id: 'reject-implement', kind: 'normal', forms: ['human-decision'], lifecycle: ['return'] },
    { rule_id: 'out-of-table', kind: 'diagnostic', forms: [], lifecycle: [] },
  ],
  dependencies: [],
} as const satisfies RecordCatalog;

export const RECORD_CATALOG = { ...catalog, body_templates: [...new Set(catalog.forms.map(form => form.body_template))] };

/** Existing FoldRule authors remain exposed, but have no second maintenance source. */
export function recordRule(id: string) {
  return { id, authors: authorsForBinding(RECORD_CATALOG, id) as (typeof RECORD_CATALOG.roles[number]['id'])[] };
}
