/** Package role facts and pure queries; human remains a protocol identity. */
export interface RoleDefinition {
  readonly id: string;
  readonly kind: 'worker' | 'coordinator';
  readonly label?: string;
  readonly host_label?: string;
  readonly skill: { readonly path: string; readonly protocol_cards: boolean };
  readonly default_route?: string;
  readonly forms: Readonly<Record<string, string>>;
  readonly continuity?: { readonly tui: boolean; readonly detached: boolean; readonly detached_override: boolean };
  readonly legacy_delivery_types: readonly string[];
}
export interface RoleData {
  readonly schema_version: 1;
  readonly unknown_role_route: string;
  readonly skill_order: readonly string[];
  readonly probe_order: readonly string[];
  readonly rule_refs: Readonly<Record<string, string>>;
  readonly roles: readonly RoleDefinition[];
}
export function roleById(data: RoleData, id: string): RoleDefinition | undefined {
  return data.roles.find(role => role.id === id);
}
export function roleForForm(data: RoleData, form: string): RoleDefinition {
  const role = data.roles.find(role => Object.hasOwn(role.forms, form));
  if (!role) throw new Error(`No role declares form '${form}'`);
  return role;
}
