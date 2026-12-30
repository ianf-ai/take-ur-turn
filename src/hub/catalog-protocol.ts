/** Shared descriptions: transport and presentation consume the same facts. */
import type { CompiledCatalog, RecordCatalog } from '../protocol/record-catalog.js';
import { RECORD_CATALOG } from './intent-catalog-data.js';
import { compileCatalog } from './record-catalog.js';
import { FOLD_MACHINE } from './publication-protocol.js';

export const COMPILED_CATALOG = compileCatalog(FOLD_MACHINE, RECORD_CATALOG);

export function fieldDescription(path: string, catalog: RecordCatalog = RECORD_CATALOG): string {
  const field = catalog.fields.find(f => f.path === path);
  const values = field?.values ?? catalog.outcomes.find(s => `payload.${s.field}` === path)?.outcomes.map(o => o.value);
  return field ? `${field.path}: ${field.meaning} (${field.shape}${values ? `; ${values.map(v => JSON.stringify(v)).join(' | ')}` : ''})` : path;
}
export function describeProtocol(input: CompiledCatalog | RecordCatalog = RECORD_CATALOG) {
  const catalog = 'catalog' in input ? input.catalog : input;
  const fields = Object.fromEntries(catalog.fields.map(f => [f.path, fieldDescription(f.path, catalog)]));
  const outcomes = catalog.outcomes.map(set => `${set.field}: ${set.outcomes.map(o => `${o.value} = ${o.meaning}`).join('; ')}`).join('\n');
  return { fields, outcomes, text: [...Object.values(fields), outcomes].join('\n') };
}

export function describeIntentProtocol(catalog: RecordCatalog = RECORD_CATALOG) {
  const parameters = catalog.intent_parameters ?? [];
  const intents = [...new Set(catalog.forms.map(f => f.intent))].map(intent =>
    `${intent}: ${catalog.forms.filter(f => f.intent === intent).map(f => f.label).join(' / ')}`).join('\n');
  const text = ['Opt-in intent construction; failures append nothing. Explicit context.publish remains open. Success returns the append result plus resolved form, references, targets and catalog_version. Side effects: a successful append may cause Notifier handoff; role labels do not authorize human decisions.',
    ...parameters.map(p => `${p.name}: ${p.meaning} (${p.shape}; ${p.required ? 'required' : 'optional'})`),
    intents, describeProtocol(catalog).text].join('\n');
  return { parameters, intents, text };
}
