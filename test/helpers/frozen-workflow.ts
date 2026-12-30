import { hubRead } from '../../src/core/hub-client.js';
/** Explicit frozen protocol fixtures for consumers; production never guesses missing metadata. */
import { loadWorkflowSnapshot } from '../../src/hub/workflow-snapshot.js';
import type { WorkflowSnapshot } from '../../src/protocol/workflow.js';
const snapshots = new Map<string, WorkflowSnapshot>();
for (const flow of ['full', 'direct', 'solo', 'design']) {
  snapshots.set(flow, await loadWorkflowSnapshot('/tmp/.context-hub', undefined, flow, true));
}
export function fixtureSnapshot(flow = 'full'): WorkflowSnapshot { return snapshots.get(flow)!; }
export function frozenTask<T extends { status?: string; flow?: string; task_id?:string }>(task: T) {
  const workflow_snapshot = fixtureSnapshot(task.flow);
  return { ...task, workflow_snapshot, workflow_digest: workflow_snapshot.digest,
    state_properties: workflow_snapshot.states[workflow_snapshot.flow]![task.status ?? workflow_snapshot.initial[workflow_snapshot.flow]!]! };
}
/** Offline planner fixtures explicitly model the packaged legacy job policy. */
export async function withFrozenPlanTask<T extends Parameters<typeof import('../../src/standalone/launcher-detached/plan.js').buildHeadlessPlan>[0]>(input:T) {
  if (input.task.workflow_snapshot) return input;
  let endpoint: URL | undefined;
  try {endpoint=new URL(input.hubUrl);}catch{}
  if (endpoint && ['127.0.0.1','localhost'].includes(endpoint.hostname) && Number(endpoint.port) >= 1024 && endpoint.port !== '3001') {
    const read = await hubRead(input.hubUrl, input.task.task_id);
    return {...input,task:{...input.task,status:read.status!,flow:read.flow!,workflow_snapshot:read.workflow_snapshot!,workflow_digest:read.workflow_digest!,state_properties:read.state_properties!}};
  }
  return {...input,task:frozenTask({...input.task,status:input.task.status ?? ({architect:'designing',reviewer:'reviewing'}[input.role] ?? 'implementing')})};
}

export function frozenState<T extends { tasks?: {status?:string;flow?:string;task_id?:string;cast?:unknown}[] }>(state:T) {
  return {...state,workflow_protocol_version:1,tasks:state.tasks?.map(frozenTask)};
}
/** Renderer/admission unit tests keep their subject local; real workflow fences are covered by integration tests. */
export async function workflowUnitMocks(actual: typeof import('../../src/core/launcher/frozen-workflow.js')) {
  const {mkdtemp,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const path=await import('node:path');
  const {afterAll}=await import('vitest');
  const root=await mkdtemp(path.join(tmpdir(),'tut-workflow-unit-'));
  afterAll(()=>rm(root,{recursive:true,force:true}));
  return {...actual,verifyWorkflowLaunch:async()=>{},prepareWorkflowLaunch:(task:Parameters<typeof actual.prepareWorkflowLaunch>[0],role:string)=>actual.prepareWorkflowLaunch(task,role,root)};
}
