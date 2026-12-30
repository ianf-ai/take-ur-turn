import type { CatalogRule } from '../protocol/record-catalog.js';

/** Protocol-only matcher. Importing the compiler must not load runtime assets. */
export function matchWorkflowRule(
  rules: readonly CatalogRule[],
  status: string,
  record: {
    role: unknown;
    content_type: unknown;
    payload: Readonly<Record<string, unknown>>;
  },
  flow: string,
): CatalogRule | undefined {
  return rules.find(({ when }) =>
    (!when.flow || when.flow.includes(flow)) &&
    (!when.status || when.status.includes(status)) &&
    (when.content_type === undefined || when.content_type === record.content_type) &&
    (when.role === undefined || when.role === record.role) &&
    (when.ack === undefined || (record.payload.ack === true) === (when.ack === 'true')) &&
    (!when.verdict || when.verdict.some(verdict => verdict === record.payload.verdict)) &&
    (!when.decision || when.decision.some(decision => decision === record.payload.decision)));
}
