import type { RecordCatalog } from '../protocol/record-catalog.js';

/** Shared by compilation and production rule assembly. Ordering is stable.
 * Damaged metadata must not prevent the old fold/append service from loading;
 * compileCatalog reports missing bindings/forms rather than throwing here. */
export function authorsForBinding(catalog: RecordCatalog, ruleId: string): string[] {
  const binding = catalog.bindings.find(b => b.rule_id === ruleId);
  if (!binding || binding.kind === 'diagnostic') return [];
  return [...new Set(binding.forms.flatMap(id => {
    const form = catalog.forms.find(f => f.id === id);
    return form?.authors ?? [];
  }))];
}
