import { projectHostProtocol, renderHostProtocol, type HostMachine, type HostVocabulary } from './host-protocol.js';
import type { RecordCatalog } from '../protocol/record-catalog.js';

/** Assemble handwritten rules and cards from the caller's protocol. */
export function renderHostSkill(
  handwritten: string,
  machine: HostMachine,
  vocabulary: HostVocabulary,
  attention: Readonly<Record<string, string>>,
  catalog: RecordCatalog,
): string {
  const cards = renderHostProtocol(projectHostProtocol(machine, attention), vocabulary, catalog);
  const separator = handwritten ? (handwritten.endsWith('\n') ? '\n' : '\n\n') : '';
  return handwritten + separator + cards;
}
