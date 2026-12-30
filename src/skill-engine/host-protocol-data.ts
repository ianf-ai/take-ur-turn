/** Human vocabulary only: no transitions, role lineups or per-rule sentences. */
import type { HostVocabulary } from './host-protocol.js';

export function hostVocabulary(roles: readonly { id: string; host_label?: string }[]): HostVocabulary {
return {
  flows: { full: '完整流程', direct: '已有设计的施工流程', solo: '免审小改流程', design: '方案评审流程' },
  states: { designing: '设计中', implementing: '实现中', reviewing: '评审中', revising: '修订中', pending_approval: '待人审批', approved: '已验收', closed: '已关闭' },
  roles: { ...Object.fromEntries(roles.map(r => [r.id, { label: r.host_label!, kind: 'worker' as const }])), human: { label: '人', kind: 'person' } },
  routes: { ...Object.fromEntries(roles.map(r => [`agent:${r.id}`, { label: r.host_label!, role: r.id }])), human: { label: '人', role: 'human' }, none: { label: '无人接手' } },
  content_type: { design: '提交方案', code_changes: '提交实现', revision: '修订交付', review: '发布评审', note: '发布说明', decision: '发布人的决定' },
  verdict: { pass: '达标且验证完成', blocked_external: '达标但验证受外部阻塞', fail_code: '实现打回', fail_design: '方案打回' },
  decision: { approve: '验收', reject: '打回', close: '关闭' },
  warnings: { OUT_OF_TABLE: '表外组合警告', CLOSED_ABSORB: '关闭吸收警告', INVALID_VERDICT: '非法评审结论警告' },
};

}
