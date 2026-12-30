import type { CompiledCatalog } from '../protocol/record-catalog.js';
import type { WorkflowSnapshot } from '../protocol/workflow.js';
export type TaskCatalog = CompiledCatalog & { readonly workflow?: WorkflowSnapshot };
/** Explicit input data, without a protocol type dependency cycle. */
export function workflowOf(compiled: CompiledCatalog): WorkflowSnapshot | undefined {
  return (compiled as TaskCatalog).workflow;
}
