/** Shared outcome facts; the explicit append path still accepts arbitrary strings. */
export const REVIEW_OUTCOMES = [
  { value: 'pass', meaning: '达标且验证完成', effect: 'advance' },
  { value: 'blocked_external', meaning: '达标，验证受外部条件阻塞', effect: 'advance' },
  { value: 'fail_code', meaning: '实现问题，退回修订', effect: 'return', response: { families: ['implementation'], followup: 'none' } },
  { value: 'fail_design', meaning: '方案问题，退回重设计', effect: 'return', response: { families: ['proposal'], followup: 'delivery-family' } },
] as const;
export const DECISION_OUTCOMES = [
  { value: 'approve', meaning: '人工验收', effect: 'end' },
  { value: 'reject', meaning: '人工打回，理由来自正文', effect: 'return', response: { families: ['proposal', 'implementation'], followup: 'none' } },
  { value: 'close', meaning: '结束任务', effect: 'end' },
] as const;
function values<const T extends readonly { readonly value: string }[]>(outcomes: T) {
  return outcomes.map(o => o.value) as { [K in keyof T]: T[K]['value'] };
}
export const REVIEW_VERDICTS = values(REVIEW_OUTCOMES);
export const DECISION_VALUES = values(DECISION_OUTCOMES);
