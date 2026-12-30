/** Unified package role entry for commands without a task. Task consumers use
 * workflow_snapshot.roles instead; package presentation/compatibility facts
 * (Host, ordering, form aliases, legacy diagnostics) remain here. */
import { readFileSync, accessSync, constants } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import type { WorkflowDeclaration } from '../protocol/workflow.js';
import type { RoleData, RoleDefinition } from '../protocol/roles.js';
import { roleById, roleForForm } from '../protocol/roles.js';
import { machineFile, packageRoot } from './builtin-machine.js';

const dataFile = machineFile('roles');
/** Role IDs here are references to workflow roles; only Host is registered here. */
type RoleMetadata = Omit<RoleDefinition, 'id' | 'label' | 'default_route' | 'skill'> & {
  readonly skill: { readonly path?: string; readonly protocol_cards: boolean };
};
type PackageRoleData = Omit<RoleData, 'roles'> & {
  readonly roles: Readonly<Record<string, RoleMetadata>>;
};
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
function load(): RoleData {
  try {
    const data: PackageRoleData = JSON.parse(readFileSync(dataFile, 'utf8'));
    if (data.schema_version !== 1 || !data.roles || typeof data.roles !== 'object' || Array.isArray(data.roles) ||
        !Array.isArray(data.skill_order) || !Array.isArray(data.probe_order) ||
        typeof data.unknown_role_route !== 'string' || !data.rule_refs ||
        !Object.keys(data.roles).length ||
        Object.entries(data.roles).some(([id, r]) => !id || !r || !['worker', 'coordinator'].includes(r.kind) ||
          typeof r.skill?.protocol_cards !== 'boolean' ||
          !r.forms || !Array.isArray(r.legacy_delivery_types) ||
          (r.kind === 'worker' && (typeof r.host_label !== 'string' || !r.continuity)) ||
          (r.kind === 'coordinator' && typeof r.skill.path !== 'string')) ||
        [...data.skill_order, ...data.probe_order].some(id => typeof id !== 'string' || !Object.hasOwn(data.roles, id))) {
      throw new Error('invalid role data');
    }
    const source = pathToFileURL(machineFile('workflow'));
    const workflow = JSON.parse(readFileSync(source, 'utf8')) as WorkflowDeclaration;
    // Worker identity, names, assets and default routes have one declaration.
    // roles.json supplies only package presentation and compatibility metadata.
    if (workflow.protocol_version !== 1 || !Array.isArray(workflow.roles) ||
        workflow.roles.length !== Object.values(data.roles).filter(role => role.kind === 'worker').length ||
        workflow.roles.some(role => typeof role.id !== 'string' || !role.id ||
          !Object.hasOwn(data.roles, role.id) || data.roles[role.id]!.kind !== 'worker' ||
          typeof role.name !== 'string' || typeof role.skill !== 'string' || typeof role.default_route !== 'string') ||
        new Set(workflow.roles.map(role => role.id)).size !== workflow.roles.length) {
      throw new Error(`invalid package workflow roles: ${source.pathname}`);
    }
    return freeze({ ...data, roles: [
      ...workflow.roles.map(role => ({ ...data.roles[role.id]!, id: role.id, label: role.name,
        default_route: role.default_route as string,
        skill: { ...data.roles[role.id]!.skill,
          path: path.relative(packageRoot, path.resolve(path.dirname(fileURLToPath(source)), role.skill)).split(path.sep).join('/') } })),
      ...Object.entries(data.roles).filter(([, role]) => role.kind === 'coordinator')
        .map(([id, role]) => ({ ...role, id, skill: { ...role.skill, path: role.skill.path! } })),
    ] });
  } catch (error) {
    throw new Error(`Cannot load role data ${dataFile}: ${(error as Error).message}`);
  }
}
export const ROLE_DATA = load();
export const WORKER_ROLES = Object.freeze(ROLE_DATA.roles.filter(r => r.kind === 'worker').map(r => r.id));
export const SKILL_ORDER = ROLE_DATA.skill_order;
export const PROBE_ORDER = ROLE_DATA.probe_order;
export const getRole = (id: string) => roleById(ROLE_DATA, id);
export const formRole = (form: string) => roleForForm(ROLE_DATA, form);
export const isWorkerRole = (id: string): boolean => WORKER_ROLES.includes(id);
export const continuityRoles = (lane: 'tui' | 'detached') => WORKER_ROLES.filter(id => getRole(id)!.continuity![lane]);
export const isLegacyDelivery = (role: string, contentType: string): boolean =>
  getRole(role)?.legacy_delivery_types.includes(contentType) === true;

/** Validate a declared skill only at the skill/launch boundary. */
export function roleSkillPath(id: string, requireReadable = true): string {
  const role = getRole(id);
  if (!role) throw new Error(`Unknown skill role '${id}'`);
  const file = path.resolve(packageRoot, role.skill.path);
  const relative = path.relative(packageRoot, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`Skill path escapes package: ${file}`);
  try { if (requireReadable) accessSync(file, constants.R_OK); }
  catch (error) { throw new Error(`Cannot read role skill ${file}: ${(error as Error).message}`); }
  return file;
}
