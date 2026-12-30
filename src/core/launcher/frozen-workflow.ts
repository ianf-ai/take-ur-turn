import { RunStore } from '../run/store.js';
import { hubRead } from '../hub-client.js';
/** Freeze the task's job text into owned launch resources; never reread its source. */
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { assertWorkflowProtocol, checkedWorkflow, workflowRole, workflowContinuityRoles, WorkflowProtocolError, type WorkflowTaskView } from '../../protocol/workflow-consumption.js';
import { assertLaunchStateGate, type LaunchStateTask } from '../../protocol/launch-policy.js';
import type { FrozenWorkflowLaunch } from '../../protocol/launch-types.js';
import type { ContextRecord } from '../../protocol/types.js';
import { canonicalJson } from '../../protocol/canonical-json.js';

export async function prepareWorkflowLaunch(task: WorkflowTaskView, role: string, hubRoot: string): Promise<FrozenWorkflowLaunch> {
  if (!path.isAbsolute(hubRoot)) throw new Error("workflow launch requires an absolute owning Hub root");
  const snapshot = checkedWorkflow(task);
  const job = workflowRole(task, role);
  if (!task.status) throw new Error('workflow position missing');
  const skill_path = new RunStore(hubRoot).writeWorkflowSkill(snapshot.digest, role, job.skill_body);
  return { continuity_roles: workflowContinuityRoles(snapshot), workflow_protocol_version: 1, digest: snapshot.digest, position: task.status, role: structuredClone(job), skill_path };
}
export function workflowPrompt(taskId: string, role: string, workflow: FrozenWorkflowLaunch): string {
  const readArgv = ['tut', 'worker', 'read', taskId, '--view', 'turn', `--position=${workflow.position}`];
  const cliRead = /^[a-zA-Z0-9_-]+$/.test(workflow.position)
    ? readArgv.join(' ')
    : `按 argv 数组逐项传参（每项是一个完整参数，不要拼接为 shell 命令）：${JSON.stringify(readArgv)}`;
  return `轮到你了（role: ${role}，position: ${workflow.position}）：请用 Context Hub 的 context.read 读取任务 ${taskId}，传 view:{kind:"turn",position:"${workflow.position}"}；读取 project 传 view:{kind:"turn"} 浏览全部索引，相关条目按版本补读。MCP 未接通时改用 CLI：${cliRead}；tut worker read project --view turn；按版本补读用 tut worker read <task_id|project> --versions <n,n,...>。按你的 role skill（${workflow.skill_path}）亲读视图全文，核对当前工作位置与冻结流程，检查索引并按版本补读必要原文，完成本轮工作后发布相应记录（context.publish；CLI 用 tut worker publish，参数见 tut help --all）。未展开不表示无效；不带 view 的全量读保留。`;
}
/** A read obtained after /state must describe the very same fold. Newer
 * evidence never inherits an earlier launch permission. */
export function bindWorkflowRead(task: LaunchStateTask, read: WorkflowTaskView & { versions: readonly ContextRecord[]; needs_attention?: boolean }, digest: string): LaunchStateTask {
  checkedWorkflow(read, digest);
  const version = read.versions.reduce((latest, record) => Math.max(latest, record.version), 0);
  if (!Number.isSafeInteger(task.version) || task.version !== version || task.status !== read.status ||
      canonicalJson(task.state_properties) !== canonicalJson(read.state_properties) ||
      (read.needs_attention !== undefined && task.needs_attention !== read.needs_attention)) {
    throw new Error('VERSION_CONFLICT: workflow state/read evidence changed during validation');
  }
  const bound = { ...task, workflow_snapshot: read.workflow_snapshot! };
  checkedWorkflow(bound, digest);
  return bound;
}
export function assertFrozenWorkflowTask(task: LaunchStateTask, role: string, workflow: FrozenWorkflowLaunch): void {
  assertWorkflowProtocol(workflow, 'launch plan');
  checkedWorkflow(task, workflow.digest);
  assertLaunchStateGate({ kind: 'round', task_id: task.task_id, role, via: 'auto', fresh: false }, task);
  if (JSON.stringify(workflow.continuity_roles) !== JSON.stringify(workflowContinuityRoles(task.workflow_snapshot!))) throw new Error('workflow continuation roles changed');
  if (task.status !== workflow.position || workflow.role.id !== role || JSON.stringify(workflowRole(task, role)) !== JSON.stringify(workflow.role)) throw new Error('workflow launch position or role changed');
}
export async function verifyWorkflowSkill(workflow: FrozenWorkflowLaunch): Promise<void> {
  if (!path.isAbsolute(workflow.skill_path) || await readFile(workflow.skill_path, 'utf8') !== workflow.role.skill_body) throw new Error('frozen launch skill unavailable or changed');
}
export async function verifyWorkflowLaunch(url: string, taskId: string, role: string, workflow: FrozenWorkflowLaunch | undefined, baseVersion?: number): Promise<void> {
  if (!workflow) throw new Error('WORKFLOW_PROTOCOL_MISMATCH: launch plan missing frozen workflow');
  assertWorkflowProtocol(workflow, 'launch plan');
  const response = await fetch(new URL('/state?include=closed', url), { signal: AbortSignal.timeout(10_000), redirect: 'error' });
  if (!response.ok) throw new Error(`workflow revalidation HTTP ${response.status}`);
  const state = await response.json() as { workflow_protocol_version?: unknown; tasks: (WorkflowTaskView & { task_id: string; version?: number; waiting_for?: string; needs_attention?: boolean })[] };
  assertWorkflowProtocol(state);
  const task = state.tasks.find(candidate => candidate.task_id === taskId);
  if (!task) throw new Error(`workflow task ${taskId} missing`);
  const read = await hubRead(url, taskId);
  checkedWorkflow(read, workflow.digest);
  if (task.workflow_digest !== read.workflow_digest) throw new WorkflowProtocolError('workflow state/read digest mismatch');
  const current = bindWorkflowRead(task, read, workflow.digest);
  assertFrozenWorkflowTask(current, role, workflow);
  if (baseVersion !== undefined && task.version !== baseVersion) throw new Error('VERSION_CONFLICT: workflow launch base version changed before marker');
  await verifyWorkflowSkill(workflow);
}
