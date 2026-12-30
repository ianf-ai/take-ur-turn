import type { CatalogRule } from './record-catalog.js';

/** Same matcher for injected machine copies and production replay. */
export function matchFoldRuleIn<T extends CatalogRule>(rules: readonly T[], status: string, record: { role: unknown; content_type: unknown; payload: Readonly<Record<string, unknown>> }, flow: string): T | undefined {
  return rules.find(({ when }) =>
    (when.flow === undefined || when.flow.includes(flow)) &&
    (when.status === undefined || when.status.includes(status)) &&
    (when.content_type === undefined || when.content_type === record.content_type) &&
    (when.role === undefined || when.role === record.role) &&
    (when.ack === undefined || (record.payload.ack === true) === (when.ack === 'true')) &&
    (when.verdict === undefined || when.verdict.some(value => value === record.payload.verdict)) &&
    (when.decision === undefined || when.decision.some(value => value === record.payload.decision)));
}
