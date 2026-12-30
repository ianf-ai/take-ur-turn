/** Package locations shared by builtin machine consumers and release checks. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const BUILTIN_MACHINE_DIR = 'workflows/builtin';
export const MACHINE_FILES = {
  workflow: 'workflow.json',
  legacy: 'workflow-legacy-v1.json',
  roles: 'roles.json',
} as const;
export const HOST_SKILL_DIR = 'host-skills';
export const packageRoot = fileURLToPath(new URL('../../', import.meta.url));

export function machineFile(name: keyof typeof MACHINE_FILES): string {
  return path.join(packageRoot, BUILTIN_MACHINE_DIR, MACHINE_FILES[name]);
}

export function hostSkillFile(name: string): string {
  return path.join(packageRoot, HOST_SKILL_DIR, name);
}

/** Flow selected when creating a task without an explicit choice. */
export const DEFAULT_FLOW = 'full';
/** Storage convention for existing tasks whose flow was never recorded. */
export const UNRECORDED_FLOW = 'full';
