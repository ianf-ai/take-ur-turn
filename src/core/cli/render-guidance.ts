import type { PublicationGuidance } from '../../protocol/publication-guidance.js';

/** Presentation only: never reconstruct capabilities or record relationships. */
export function renderGuidance(value: PublicationGuidance | undefined): string[] {
  if (!value) return ['', '此 Hub 未提供本轮指引；按完整日志与既有显式发布方式处理。'];
  if (value.schema_version !== 1) return ['', '此 Hub 提供了未知版本的指引；按完整日志与既有显式发布方式处理。'];
  const lines = ['', `本轮指引（${value.quality}，依据 v${value.basis_version}）`, ...value.messages];
  for (const [role, group] of Object.entries(value.by_role)) {
    lines.push(`${role}:`);
    for (const action of group.actions) lines.push(`  [${action.availability}] ${action.explanation}`);
    if (!group.actions.length) lines.push('  已知当前无动作。');
    for (const item of group.pending_returns) lines.push(`  [${item.disposition}] ${item.explanation}`);
    lines.push(...group.messages.map(message => `  ${message}`));
  }
  for (const item of value.unresolved_returns) lines.push(`  [${item.disposition}] ${item.explanation}`);
  if (value.quality === 'unavailable') lines.push('指引投影不可用；请按完整日志处理。');
  return lines;
}
