import { WORKER_ROLES, SKILL_ORDER } from '../../hub/role-catalog.js';
import path from "node:path";
import { parseAgentBinding } from "../common/config-intent.js";
import { AgentCommandError, parseAgentInvocation, parseAgentRoute } from "../../protocol/agent-command.js";
import type { AgentRoute, Cast, CheckoutRoute, Flow } from "../../protocol/types.js";
import type { ReadViewRequest } from '../../protocol/read-view.js';
import { DEFAULT_HUB_URL, DEFAULT_EVENT_PORT } from "./shared.js";

// --- parsed shapes (frozen — handlers consume these) -------------------------

export type ParsedArgs =
  | { command: "version" }
  | { command: "help"; all: boolean }
  | { command: "agent"; action: "probe" | "setup"; id: string; from?: string }
  | { command: "agent"; action: "add"; id: string; from: string }
  | { command: "agent"; action: "add"; id: string; binding: import("../common/config-intent.js").AgentBinding }
  | { command: "run"; argv: string[]; task_id?: string; fixPreflight: boolean }
  | { command: "ps"; json: boolean }
  | { command: "attach" | "stop" | "repair-run"; run_id: string }
  | { command: "resume"; run_id: string; instruction?: string; fixPreflight: boolean }
  | { command: "live-view"; layout: string }
  | { command: "mcp" }
  | { command: "serve"; port?: number; root: string }
  | {
      command: "notify";
      url: string;
      interval: number;
      eventPort: number;
      stallTimeoutMin: number;
      /** Optional so the default parse shape remains backward compatible. */
      workingTimeoutSec?: number;
    }
  | { command: "mode"; mode: "manual" | "auto"; url: string }
  | { command: "config"; action: "get" | "set"; key: string; value?: string; root: string }
  | { command: "start-next"; task_id?: string; url: string; force: boolean; fresh: boolean }
  | { command: "launch"; args: string[] }
  | { command: "watch"; task_id?: string; url: string; interval: number }
  | {
      command: "create";
      workflow?: { path: string };
      title: string;
      description: string;
      creator: string;
      role: string;
      flow?: Flow;
      cast?: Cast;
      checkout?: CheckoutRoute;
      url?: string;
    }
  | {
      command: "publish";
      task_id: string;
      role: string;
      content_type?: string;
      intent?: string;
      outcome?: string;
      targets?: string[];
      primaryTarget?: string;
      catalogVersion?: string;
      fieldsFile?: string;
      codeChanged?: boolean;
      noCodeReason?: string;
      summary: string;
      body?: string;
      payloadFile?: string;
      exitConditionsFile?: string;
      verdict?: string;
      commits?: string[];
      refVersion?: number;
      expectedVersion?: number;
      agent?: string;
      model?: string;
      url?: string;
    }
  | { command: "read"; task_id: string; sinceVersion?: number; view?: ReadViewRequest; json: boolean; url?: string }
  | { command: "list"; status?: string; json: boolean; url?: string }
  | { command: "status"; json: boolean; url?: string }
  | { command: "stats"; root: string; tasks: string[]; json: boolean }
  | { command: "doctor"; root: string; url: string; json: boolean; checkout: string; fixPreflight: boolean }
  | {
      command: "repair-meta";
      fromSnapshot?: string;
      task_id: string;
      title?: string;
      description?: string;
      creator?: string;
      createdAt?: string;
      flow?: Flow;
      cast?: Cast;
      checkout?: CheckoutRoute;
      url: string;
    }
  | { command: "recover-record"; task_id: string; recordFile: string; from: string; source?: string; url: string }
  | { command: "prune"; task_id: string; by: string; reason: string; archive?: string; url: string }
  | { command: "decide"; task_id: string; decision: "approve" | "reject" | "close"; by: string; reason?: string; url?: string }
  | { command: "ack"; task_id: string; note?: string; url?: string }
  | { command: "assign"; role: string; agent: AgentRoute }
  | { command: "up"; dryRun: boolean; adopt?: boolean; url?: string; eventPort?: number; root?: string }
  | { command: "down"; root?: string }
  | { command: "skill"; role: string; task_id?: string; url?: string }
  | { command: "workflow"; action: "freeze-existing"; url: string }
  | { command: "workflow"; action: "relocate-snapshots"; to: 'refs' | 'inline'; task_id?: string; dry_run: boolean; url: string }
  | { command: "init" }
  | { command: "usage"; error?: string };

// --- shared tokenizer ---------------------------------------------------------

interface Tokens {
  positionals: string[];
  flags: Map<string, string>;
  /** All values for explicitly repeatable value flags, in input order. */
  repeated: Map<string, string[]>;
  bools: Set<string>;
}

interface FlagSpec {
  /** value-taking flags legal for this command */
  values: ReadonlySet<string>;
  /** boolean flags legal for this command */
  bools?: ReadonlySet<string>;
  /** value flags which may occur more than once (currently create --cast). */
  repeatable?: ReadonlySet<string>;
}

function tokenize(args: readonly string[], spec: FlagSpec): Tokens | { error: string } {
  const positionals: string[] = [];
  const flags = new Map<string, string>();
  const repeated = new Map<string, string[]>();
  const bools = new Set<string>();
  const boolSpec = spec.bools ?? new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      if (name.length === 0) return { error: `unknown argument: ${arg}` };
      if (!spec.values.has(name) && !boolSpec.has(name)) {
        return { error: `unknown argument: --${name}` };
      }
      if (flags.has(name) || bools.has(name)) {
        if (!spec.repeatable?.has(name) || bools.has(name)) return { error: `duplicate flag: --${name}` };
        const next = args[i + 1];
        if (eq === -1 && (next === undefined || next.startsWith("--"))) {
          return { error: `--${name} requires a value` };
        }
        const value = eq === -1 ? next! : arg.slice(eq + 1);
        const values = repeated.get(name) ?? [flags.get(name)!];
        values.push(value);
        repeated.set(name, values);
        if (eq === -1) i++;
        continue;
      }
      if (boolSpec.has(name)) {
        if (eq !== -1) return { error: `--${name} does not take a value` };
        bools.add(name);
      } else if (eq !== -1) {
        flags.set(name, arg.slice(eq + 1));
      } else {
        const next = args[i + 1];
        if (next === undefined || next.startsWith("--")) {
          return { error: `--${name} requires a value` };
        }
        flags.set(name, next);
        i++;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags, repeated, bools };
}

type FlagResult<T> = { value: T } | { error: string };

/**
 * Positional-count check: commands taking a fixed number of positionals
 * reject extras as usage errors instead of silently ignoring them.
 */
function extraPositionalError(tokens: Tokens, expected: number): string | undefined {
  const extra = tokens.positionals[expected];
  return extra === undefined ? undefined : `unexpected argument: ${extra}`;
}

function intFlag(tokens: Tokens, name: string): FlagResult<number> | { value?: undefined; error?: undefined } {
  const raw = tokens.flags.get(name);
  if (raw === undefined) return {};
  if (!/^\d+$/.test(raw)) {
    return { error: `--${name} requires a non-negative integer, got: ${raw}` };
  }
  return { value: Number.parseInt(raw, 10) };
}

/** Listener ports cannot use serve's special ephemeral-port value (0). */
function positiveIntFlag(tokens: Tokens, name: string): FlagResult<number> | { value?: undefined; error?: undefined } {
  const parsed = intFlag(tokens, name);
  if ("error" in parsed) return parsed;
  if (parsed.value === 0) return { error: `--${name} requires a positive integer, got: 0` };
  return parsed;
}

function strFlag(tokens: Tokens, name: string): string | undefined {
  return tokens.flags.get(name);
}

function strFlags(tokens: Tokens, name: string): string[] {
  return tokens.repeated.get(name) ?? (tokens.flags.has(name) ? [tokens.flags.get(name)!] : []);
}

function requireStr(tokens: Tokens, name: string): FlagResult<string> {
  const v = tokens.flags.get(name);
  if (v === undefined || v.length === 0) return { error: `--${name} is required` };
  return { value: v };
}

function flagValue<T>(r: FlagResult<T> | { value?: undefined; error?: undefined }): T | undefined {
  return "value" in r ? r.value : undefined;
}

function flagError(r: FlagResult<unknown> | { value?: undefined; error?: undefined }): string | undefined {
  return "error" in r ? r.error : undefined;
}

// --- per-command parsers ------------------------------------------------------

const JSON_BOOLS = new Set(["json"]);

function parseServe(args: readonly string[]): ParsedArgs {
  const t = tokenize(args, { values: new Set(["port", "root"]) });
  if ("error" in t) return { command: "usage", error: t.error };
  const port = intFlag(t, "port");
  const portErr = flagError(port);
  if (portErr !== undefined) return { command: "usage", error: portErr };
  const portValue = flagValue(port);
  const root = strFlag(t, "root") ?? ".context-hub";
  return { command: "serve", ...(portValue !== undefined ? { port: portValue } : {}), root };
}

function parseNotify(args: readonly string[]): ParsedArgs {
  const t = tokenize(args, {
    values: new Set(["url", "interval", "event-port", "stall-timeout", "working-timeout", "launch-working-timeout", "launch-timeout"]),
  });
  if ("error" in t) return { command: "usage", error: t.error };
  for (const name of ["interval", "stall-timeout"] as const) {
    const err = flagError(intFlag(t, name));
    if (err !== undefined) return { command: "usage", error: err };
  }
  const eventPort = positiveIntFlag(t, "event-port");
  const eventPortErr = flagError(eventPort);
  if (eventPortErr !== undefined) return { command: "usage", error: eventPortErr };
  const workingFlags = ["working-timeout", "launch-working-timeout", "launch-timeout"] as const;
  const workingValues: number[] = [];
  for (const name of workingFlags) {
    const err = flagError(intFlag(t, name));
    if (err !== undefined) return { command: "usage", error: err };
    const value = flagValue(intFlag(t, name));
    if (value !== undefined) workingValues.push(value);
  }
  if (workingValues.length > 1) {
    return { command: "usage", error: "notify accepts only one working-timeout flag" };
  }
  const workingTimeoutSec = workingValues[0];
  return {
    command: "notify",
    url: strFlag(t, "url") ?? process.env.TUT_HUB_URL ?? DEFAULT_HUB_URL,
    interval: flagValue(intFlag(t, "interval")) ?? 5,
    eventPort: flagValue(eventPort) ?? DEFAULT_EVENT_PORT,
    stallTimeoutMin: flagValue(intFlag(t, "stall-timeout")) ?? 30,
    ...(workingTimeoutSec !== undefined ? { workingTimeoutSec } : {}),
  };
}

function parseMode(args: readonly string[]): ParsedArgs {
  const t = tokenize(args, { values: new Set(["url"]) });
  if ("error" in t) return { command: "usage", error: t.error };
  const extra = extraPositionalError(t, 1);
  if (extra !== undefined) return { command: "usage", error: extra };
  const mode = t.positionals[0];
  if (mode !== "manual" && mode !== "auto") {
    return { command: "usage", error: `mode must be manual or auto, got: ${mode ?? "(missing)"}` };
  }
  return { command: "mode", mode, url: strFlag(t, "url") ?? process.env.TUT_HUB_URL ?? DEFAULT_HUB_URL };
}

function parseConfig(args: readonly string[]): ParsedArgs {
  const t = tokenize(args, { values: new Set(["root"]) });
  if ("error" in t) return { command: "usage", error: t.error };
  const action = t.positionals[0];
  if (action !== "get" && action !== "set") {
    return { command: "usage", error: `config action must be get or set, got: ${action ?? "(missing)"}` };
  }
  const key = t.positionals[1];
  if (key === undefined || key.length === 0) {
    return { command: "usage", error: `config ${action} requires a key` };
  }
  if (action === "get") {
    const extra = extraPositionalError(t, 2);
    if (extra !== undefined) return { command: "usage", error: extra };
    return { command: "config", action, key, root: strFlag(t, "root") ?? ".context-hub" };
  }
  const value = t.positionals[2];
  if (value === undefined) {
    return { command: "usage", error: "config set requires a value (use \"\" to clear a list)" };
  }
  const extra = extraPositionalError(t, 3);
  if (extra !== undefined) return { command: "usage", error: extra };
  return { command: "config", action, key, value, root: strFlag(t, "root") ?? ".context-hub" };
}

function parseStartNext(args: readonly string[]): ParsedArgs {
  const t = tokenize(args, { values: new Set(["url"]), bools: new Set(["force", "fresh"]) });
  if ("error" in t) return { command: "usage", error: t.error };
  const extra = extraPositionalError(t, 1);
  if (extra !== undefined) return { command: "usage", error: extra };
  const taskId = t.positionals[0]; // optional: no-arg default selection applies below
  return {
    command: "start-next",
    ...(taskId !== undefined ? { task_id: taskId } : {}),
    url: strFlag(t, "url") ?? process.env.TUT_HUB_URL ?? DEFAULT_HUB_URL,
    force: t.bools.has("force"),
    fresh: t.bools.has("fresh"),
  };
}

function parseWatch(args: readonly string[]): ParsedArgs {
  const t = tokenize(args, { values: new Set(["url", "interval"]) });
  if ("error" in t) return { command: "usage", error: t.error };
  const extra = extraPositionalError(t, 1);
  if (extra !== undefined) return { command: "usage", error: extra };
  const intervalErr = flagError(intFlag(t, "interval"));
  if (intervalErr !== undefined) return { command: "usage", error: intervalErr };
  const taskId = t.positionals[0]; // optional: same no-arg default selection as start-next
  return {
    command: "watch",
    ...(taskId !== undefined ? { task_id: taskId } : {}),
    url: strFlag(t, "url") ?? process.env.TUT_HUB_URL ?? DEFAULT_HUB_URL,
    interval: flagValue(intFlag(t, "interval")) ?? 5,
  };
}

const CAST_ROLES = WORKER_ROLES;

/** Split legacy comma shorthand only at a known role= boundary. */
function splitCastEntries(raw: string): string[] {
  const boundary = new RegExp(`,(?=\\s*(?:${CAST_ROLES.map(role => role.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})=)`, 'u');
  return raw.split(boundary).map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

function parseCastPairs(raw: string, custom = false): { cast: Cast } | { error: string } {
  const out: Cast = {};
  for (const pair of splitCastEntries(raw)) {
    const eq = pair.indexOf("=");
    if (eq <= 0) return { error: `--cast entries must be role=agent pairs, got: '${pair}'` };
    const role = pair.slice(0, eq).trim();
    const command = pair.slice(eq + 1).trim();
    if (!custom && !(CAST_ROLES as readonly string[]).includes(role)) {
      return { error: `--cast role must be ${CAST_ROLES.join('|')}, got: '${role}'` };
    }
    if (command.length === 0) return { error: `--cast agent for '${role}' must be non-empty` };
    try {
      out[role as keyof Cast] = parseAgentRoute(command, `--cast agent for '${role}'`);
    } catch (e) {
      const message = e instanceof AgentCommandError ? e.message : "invalid command";
      return { error: `--cast agent for '${role}' is invalid: ${message}` };
    }
  }
  if (Object.keys(out).length === 0) return { error: `--cast entries must be role=agent pairs, got: '${raw}'` };
  return { cast: out };
}

function checkoutPart(value: unknown, field: string): string | undefined | { error: string } {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0 || /[\u0000\r\n]/u.test(value)) {
    return { error: `--${field} must be a non-empty string without NUL/CR/LF` };
  }
  return value;
}

/** Parse the CLI's explicit checkout route without resolving it against cwd. */
function parseCheckoutSpec(
  raw: string | undefined,
  pathValue: string | undefined,
  refValue: string | undefined,
): CheckoutRoute | undefined | { error: string } {
  if (raw === undefined && pathValue === undefined && refValue === undefined) return undefined;

  let route: CheckoutRoute;
  if (raw === undefined) {
    route = { kind: "worktree" };
  } else {
    const spec = raw.trim();
    if (spec === "current") {
      route = { kind: "current" };
    } else if (spec === "worktree") {
      route = { kind: "worktree" };
    } else if (spec.startsWith("worktree:") || spec.startsWith("worktree=")) {
      route = { kind: "worktree", path: spec.slice("worktree:".length) };
      if (spec.startsWith("worktree=")) route = { kind: "worktree", path: spec.slice("worktree=".length) };
    } else if (spec.startsWith("{")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(spec);
      } catch {
        return { error: "--checkout JSON must be valid JSON" };
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return { error: "--checkout JSON must be a checkout object" };
      }
      const candidate = parsed as Record<string, unknown>;
      if (candidate.kind === "current") route = { kind: "current" };
      else if (candidate.kind === "worktree") {
        const parsedPath = checkoutPart(candidate.path, "checkout.path");
        if (typeof parsedPath === "object") return parsedPath;
        const parsedRef = checkoutPart(candidate.ref, "checkout.ref");
        if (typeof parsedRef === "object") return parsedRef;
        route = {
          kind: "worktree",
          ...(parsedPath !== undefined ? { path: parsedPath } : {}),
          ...(parsedRef !== undefined ? { ref: parsedRef } : {}),
        };
      } else {
        return { error: "--checkout.kind must be current or worktree" };
      }
    } else if (path.isAbsolute(spec) || spec.startsWith("./") || spec.startsWith("../") || /^[A-Za-z]:[\\/]/u.test(spec) || spec.startsWith("\\\\")) {
      // A path-only spelling is accepted as a convenience; the documented
      // unambiguous form remains `worktree:<path>`.
      route = { kind: "worktree", path: spec };
    } else {
      return { error: `--checkout must be current, worktree:<path>, or a checkout JSON object; got: ${raw}` };
    }
  }

  if (route.kind === "current") {
    if (pathValue !== undefined || refValue !== undefined) {
      return { error: "--checkout current cannot be combined with --checkout-path/--checkout-ref" };
    }
    return route;
  }

  if (route.path !== undefined && pathValue !== undefined) {
    return { error: "checkout path was specified more than once" };
  }
  if (route.ref !== undefined && refValue !== undefined) {
    return { error: "checkout ref was specified more than once" };
  }
  const mergedPath = route.path ?? pathValue;
  const mergedRef = route.ref ?? refValue;
  const checkedPath = checkoutPart(mergedPath, "checkout-path");
  if (typeof checkedPath === "object") return checkedPath;
  const checkedRef = checkoutPart(mergedRef, "checkout-ref");
  if (typeof checkedRef === "object") return checkedRef;
  if (checkedPath === undefined) {
    return {
      error:
        "worktree checkout requires a path (--checkout worktree:<path> or --checkout-path <path>); ref alone is not launchable — a ref may only annotate a path",
    };
  }
  return {
    kind: "worktree",
    ...(checkedPath !== undefined ? { path: checkedPath } : {}),
    ...(checkedRef !== undefined ? { ref: checkedRef } : {}),
  };
}

function parseCreate(args: readonly string[]): ParsedArgs {
  const t = tokenize(args, {
    values: new Set([
      "title", "description", "creator", "role", "flow", "cast", "checkout", "workflow-file",
      "checkout-kind", "checkout-path", "checkout-ref", "worktree", "worktree-path", "worktree-ref", "url",
    ]),
    repeatable: new Set(["cast"]),
  });
  if ("error" in t) return { command: "usage", error: t.error };
  const title = requireStr(t, "title");
  if ("error" in title) return { command: "usage", error: title.error };
  const description = requireStr(t, "description");
  if ("error" in description) return { command: "usage", error: description.error };
  const creator = requireStr(t, "creator");
  if ("error" in creator) return { command: "usage", error: creator.error };
  const role = requireStr(t, "role");
  if ("error" in role) return { command: "usage", error: role.error };
  // Flow enum: full (default) | direct | solo | design — mirrors context.create's schema.
  const workflowPath = strFlag(t, "workflow-file");
  const flow = strFlag(t, "flow");
  if (workflowPath !== undefined && flow === undefined) return { command: "usage", error: "--workflow-file requires --flow" };
  if (workflowPath === undefined && flow !== undefined && flow !== "full" && flow !== "direct" && flow !== "solo" && flow !== "design") {
    return { command: "usage", error: `--flow must be full|direct|solo|design, got: ${flow}` };
  }
  const castValues = strFlags(t, "cast");
  let cast: Cast | undefined;
  for (const castRaw of castValues) {
    const parsed = parseCastPairs(castRaw, workflowPath !== undefined);
    if ("error" in parsed) return { command: "usage", error: parsed.error };
    cast = { ...(cast ?? {}), ...parsed.cast };
  }
  let checkoutSpec = strFlag(t, "checkout") ?? strFlag(t, "worktree");
  if (strFlag(t, "checkout") !== undefined && strFlag(t, "worktree") !== undefined) {
    return { command: "usage", error: "--checkout and --worktree are mutually exclusive" };
  }
  const checkoutKind = strFlag(t, "checkout-kind");
  if (checkoutKind !== undefined && checkoutKind !== "current" && checkoutKind !== "worktree") {
    return { command: "usage", error: "--checkout-kind must be current or worktree" };
  }
  if (checkoutKind === "current") {
    if (checkoutSpec !== undefined && checkoutSpec !== "current") {
      return { command: "usage", error: "--checkout-kind current conflicts with the worktree checkout spec" };
    }
    checkoutSpec = "current";
  } else if (checkoutKind === "worktree") {
    if (checkoutSpec === "current") {
      return { command: "usage", error: "--checkout-kind worktree conflicts with --checkout current" };
    }
    checkoutSpec ??= "worktree";
  }
  const checkoutPath = strFlag(t, "checkout-path") ?? strFlag(t, "worktree-path");
  if (strFlag(t, "checkout-path") !== undefined && strFlag(t, "worktree-path") !== undefined) {
    return { command: "usage", error: "--checkout-path and --worktree-path are mutually exclusive" };
  }
  const checkoutRef = strFlag(t, "checkout-ref") ?? strFlag(t, "worktree-ref");
  if (strFlag(t, "checkout-ref") !== undefined && strFlag(t, "worktree-ref") !== undefined) {
    return { command: "usage", error: "--checkout-ref and --worktree-ref are mutually exclusive" };
  }
  const checkout = parseCheckoutSpec(checkoutSpec, checkoutPath, checkoutRef);
  if (checkout !== undefined && "error" in checkout) return { command: "usage", error: checkout.error };
  const url = strFlag(t, "url");
  return {
    command: "create",
    ...(workflowPath !== undefined ? { workflow: { path: workflowPath } } : {}),
    title: title.value,
    description: description.value,
    creator: creator.value,
    role: role.value,
    ...(flow !== undefined ? { flow } : {}),
    ...(cast !== undefined ? { cast } : {}),
    ...(checkout !== undefined ? { checkout } : {}),
    ...(url !== undefined ? { url } : {}),
  };
}

function parsePublish(args: readonly string[]): ParsedArgs {
  const t = tokenize(args, {
    values: new Set([
      "role", "content-type", "summary", "body", "payload-file", "exit-conditions-file", "verdict",
      "commits", "ref-version", "expected-version", "agent", "model", "url",
      "intent", "outcome", "targets", "primary-target", "catalog-version", "fields-file", "code-changed", "no-code-reason",
    ]),
  });
  if ("error" in t) return { command: "usage", error: t.error };
  const extra = extraPositionalError(t, 1);
  if (extra !== undefined) return { command: "usage", error: extra };
  const taskId = t.positionals[0];
  if (taskId === undefined) return { command: "usage", error: "publish requires a task_id" };
  const role = requireStr(t, "role");
  if ("error" in role) return { command: "usage", error: role.error };
  const intent = strFlag(t, 'intent');
  const contentType = strFlag(t, 'content-type');
  if (intent === undefined && contentType === undefined) return { command: 'usage', error: 'publish requires --content-type or --intent' };
  if (intent !== undefined && ['content-type', 'verdict', 'ref-version'].some(k => strFlag(t, k) !== undefined))
    return { command: 'usage', error: '--intent is mutually exclusive with --content-type, --verdict and --ref-version' };
  const intentFlags = ['outcome', 'targets', 'primary-target', 'catalog-version', 'fields-file', 'code-changed', 'no-code-reason'];
  if (intent === undefined && intentFlags.some(k => strFlag(t, k) !== undefined)) return { command: 'usage', error: 'intent options require --intent' };
  if (intent !== undefined && ['expected-version', 'catalog-version'].some(k => strFlag(t, k) === undefined))
    return { command: 'usage', error: '--intent requires --expected-version and --catalog-version from read' };
  const codeChanged = strFlag(t, 'code-changed');
  if (codeChanged !== undefined && !['true', 'false'].includes(codeChanged)) return { command: 'usage', error: '--code-changed requires true or false' };
  const summary = requireStr(t, "summary");
  if ("error" in summary) return { command: "usage", error: summary.error };
  const body = strFlag(t, "body");
  const payloadFile = strFlag(t, "payload-file");
  const exitConditionsFile = strFlag(t, "exit-conditions-file");
  if (body === undefined && payloadFile === undefined) {
    return { command: "usage", error: "either --body or --payload-file is required" };
  }
  if (body !== undefined && payloadFile !== undefined) {
    return { command: "usage", error: "--body and --payload-file are mutually exclusive" };
  }
  for (const name of ["ref-version", "expected-version"] as const) {
    const err = flagError(intFlag(t, name));
    if (err !== undefined) return { command: "usage", error: err };
  }
  const refVersion = flagValue(intFlag(t, "ref-version"));
  const expectedVersion = flagValue(intFlag(t, "expected-version"));
  const verdict = strFlag(t, "verdict");
  const commitsRaw = strFlag(t, "commits");
  const commits = commitsRaw?.split(",").map((c) => c.trim()).filter((c) => c.length > 0);
  const agent = strFlag(t, "agent");
  const model = strFlag(t, "model");
  const url = strFlag(t, "url");
  return {
    command: "publish",
    task_id: taskId,
    role: role.value,
    ...(contentType !== undefined ? { content_type: contentType } : {}),
    ...(intent !== undefined ? { intent } : {}),
    ...(strFlag(t, 'outcome') !== undefined ? { outcome: strFlag(t, 'outcome')! } : {}),
    ...(strFlag(t, 'targets') !== undefined ? { targets: strFlag(t, 'targets')!.split(',') } : {}),
    ...(strFlag(t, 'primary-target') !== undefined ? { primaryTarget: strFlag(t, 'primary-target')! } : {}),
    ...(strFlag(t, 'catalog-version') !== undefined ? { catalogVersion: strFlag(t, 'catalog-version')! } : {}),
    ...(strFlag(t, 'fields-file') !== undefined ? { fieldsFile: strFlag(t, 'fields-file')! } : {}),
    ...(codeChanged !== undefined ? { codeChanged: codeChanged === 'true' } : {}),
    ...(strFlag(t, 'no-code-reason') !== undefined ? { noCodeReason: strFlag(t, 'no-code-reason')! } : {}),
    summary: summary.value,
    ...(body !== undefined ? { body } : {}),
    ...(payloadFile !== undefined ? { payloadFile } : {}),
    ...(exitConditionsFile !== undefined ? { exitConditionsFile } : {}),
    ...(verdict !== undefined ? { verdict } : {}),
    ...(commits !== undefined ? { commits } : {}),
    ...(refVersion !== undefined ? { refVersion } : {}),
    ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(url !== undefined ? { url } : {}),
  };
}

function parseRead(args: readonly string[]): ParsedArgs {
  const t = tokenize(args, { values: new Set(["since-version", "url", "view", "position", "versions"]), bools: JSON_BOOLS });
  if ("error" in t) return { command: "usage", error: t.error };
  const extra = extraPositionalError(t, 1);
  if (extra !== undefined) return { command: "usage", error: extra };
  const taskId = t.positionals[0];
  if (taskId === undefined) return { command: "usage", error: "read requires a task_id" };
  const since = intFlag(t, "since-version");
  const sinceErr = flagError(since);
  if (sinceErr !== undefined) return { command: "usage", error: sinceErr };
  const sinceValue = flagValue(since);
  let view: ReadViewRequest | undefined;
  const kind = strFlag(t, 'view'), position = strFlag(t, 'position'), versions = strFlag(t, 'versions');
  if (kind !== undefined || position !== undefined || versions !== undefined) {
    let error: string | undefined;
    if (sinceValue !== undefined) error = '--since-version and view flags are mutually exclusive';
    else if (versions !== undefined) {
      if (kind !== undefined || position !== undefined) error = '--versions cannot be combined with --view or --position';
      else if (!/^[1-9]\d*(,[1-9]\d*)*$/.test(versions) || versions.split(',').some(v => !Number.isSafeInteger(Number(v)))) error = '--versions requires positive integers separated by commas';
      else view = { kind: 'records', versions: [...new Set(versions.split(',').map(Number))].sort((a, b) => a - b) };
    } else if (kind !== 'turn') error = '--view must be turn; --position requires --view turn';
    else if (taskId === 'project' && position !== undefined) error = 'project turn view must not have --position';
    else if (taskId !== 'project' && !position?.trim()) error = 'task turn view requires --position';
    else view = { kind: 'turn', ...(position !== undefined ? { position } : {}) };
    if (error) return { command: 'usage', error };
  }
  const url = strFlag(t, "url");
  return {
    command: "read",
    task_id: taskId,
    ...(sinceValue !== undefined ? { sinceVersion: sinceValue } : {}),
    ...(view !== undefined ? { view } : {}),
    json: t.bools.has("json"),
    ...(url !== undefined ? { url } : {}),
  };
}

function parseList(args: readonly string[]): ParsedArgs {
  const t = tokenize(args, { values: new Set(["status", "url"]), bools: JSON_BOOLS });
  if ("error" in t) return { command: "usage", error: t.error };
  const status = strFlag(t, "status");
  const listUrl = strFlag(t, "url");
  return {
    command: "list",
    ...(status !== undefined ? { status } : {}),
    json: t.bools.has("json"),
    ...(listUrl !== undefined ? { url: listUrl } : {}),
  };
}

function parseStatus(args: readonly string[]): ParsedArgs {
  const tasks = args.includes('--tasks');
  const t = tokenize(args, { values: new Set(tasks ? ['url', 'status'] : ['url']), bools: new Set([...JSON_BOOLS, 'runs', 'tasks']) });
  if ("error" in t) return { command: "usage", error: t.error };
  if (t.bools.has('tasks') && t.bools.has('runs')) return { command: 'usage', error: '--tasks and --runs are mutually exclusive' };
  if (t.bools.has('tasks')) return parseList(args.filter(arg => arg !== '--tasks'));
  // Delegate validation and output for the offline view; --url is task-only.
  if (t.bools.has('runs')) return parseProcessCommand('ps', args.filter(arg => arg !== '--runs'));
  const extra = extraPositionalError(t, 0);
  if (extra !== undefined) return { command: "usage", error: extra };
  const url = strFlag(t, "url");
  return { command: "status", json: t.bools.has("json"), ...(url !== undefined ? { url } : {}) };
}

/** doctor's run entry needs only the storage root and the hub base URL —
 *  the same defaults serve/config use (cwd's .context-hub, DEFAULT_HUB_URL).
 *  adds the preflight pair: --checkout names the INSPECTED checkout
 *  (default cwd — distinct from --root, which stays the STORAGE directory). */
function parseDoctor(args: readonly string[]): ParsedArgs {
  const t = tokenize(args, { values: new Set(["root", "url", "checkout"]), bools: new Set([...JSON_BOOLS, "fix-preflight"]) });
  if ("error" in t) return { command: "usage", error: t.error };
  const extra = extraPositionalError(t, 0);
  if (extra !== undefined) return { command: "usage", error: extra };
  return {
    command: "doctor",
    root: strFlag(t, "root") ?? ".context-hub",
    url: strFlag(t, "url") ?? process.env.TUT_HUB_URL ?? DEFAULT_HUB_URL,
    json: t.bools.has("json"),
    checkout: strFlag(t, "checkout") ?? process.cwd(),
    fixPreflight: t.bools.has("fix-preflight"),
  };
}

/**
 * tut repair-meta — the CLI client of POST /repair-meta (meta-rebuild).
 * Every flag mirrors one JSON body field of the
 * endpoint; absent flags OMIT the field so the store-side fallbacks apply
 * (title → task_id, flow → full). Values pass through untouched — the store
 * is the single validation authority, so a bad value comes back as an
 * honest 400 rather than a silently repaired default (http.ts's
 * parseRepairMetaBody discipline). Reuses create's --cast/--checkout
 * parsers so the rebuild surfaces accept the same spellings create does.
 */
function parseRepairMeta(args: readonly string[]): ParsedArgs {
  const t = tokenize(args, {
    values: new Set(["from-snapshot", "title", "description", "creator", "created-at", "flow", "cast", "checkout", "url"]),
    repeatable: new Set(["cast"]),
  });
  if ("error" in t) return { command: "usage", error: t.error };
  const extra = extraPositionalError(t, 1);
  if (extra !== undefined) return { command: "usage", error: extra };
  const taskId = t.positionals[0];
  if (taskId === undefined) return { command: "usage", error: "repair-meta requires a task_id" };
  const flow = strFlag(t, "flow");
  if (flow !== undefined && flow !== "full" && flow !== "direct" && flow !== "solo" && flow !== "design") {
    return { command: "usage", error: `--flow must be full|direct|solo|design, got: ${flow}` };
  }
  let cast: Cast | undefined;
  for (const castRaw of strFlags(t, "cast")) {
    const parsed = parseCastPairs(castRaw);
    if ("error" in parsed) return { command: "usage", error: parsed.error };
    cast = { ...(cast ?? {}), ...parsed.cast };
  }
  const checkout = parseCheckoutSpec(strFlag(t, "checkout"), undefined, undefined);
  if (checkout !== undefined && "error" in checkout) return { command: "usage", error: checkout.error };
  const title = strFlag(t, "title");
  const description = strFlag(t, "description");
  const creator = strFlag(t, "creator");
  const createdAt = strFlag(t, "created-at");
  const url = strFlag(t, "url");
  return {
    command: "repair-meta",
    ...(strFlag(t, "from-snapshot") !== undefined ? { fromSnapshot: strFlag(t, "from-snapshot")! } : {}),
    task_id: taskId,
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(creator !== undefined ? { creator } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(flow !== undefined ? { flow } : {}),
    ...(cast !== undefined ? { cast } : {}),
    ...(checkout !== undefined ? { checkout } : {}),
    url: url ?? process.env.TUT_HUB_URL ?? DEFAULT_HUB_URL,
  };
}

/**
 * tut recover-record — the CLI client of POST /recover-record (record-recovery):
 * exactly the endpoint's three required fields
 * (task_id, record_file, from_path) plus the optional provenance note.
 * record_file is a file NAME within the task directory (v003.note.json),
 * not a path; --from is the local path to the recovered original bytes.
 */
function parseRecoverRecord(args: readonly string[]): ParsedArgs {
  const t = tokenize(args, { values: new Set(["from", "source", "url"]) });
  if ("error" in t) return { command: "usage", error: t.error };
  const extra = extraPositionalError(t, 2);
  if (extra !== undefined) return { command: "usage", error: extra };
  const taskId = t.positionals[0];
  if (taskId === undefined) return { command: "usage", error: "recover-record requires a task_id" };
  const recordFile = t.positionals[1];
  if (recordFile === undefined) {
    return { command: "usage", error: "recover-record requires a record file name (e.g. v003.note.json)" };
  }
  const from = requireStr(t, "from");
  if ("error" in from) return { command: "usage", error: from.error };
  const source = strFlag(t, "source");
  const url = strFlag(t, "url");
  return {
    command: "recover-record",
    task_id: taskId,
    recordFile,
    from: from.value,
    ...(source !== undefined ? { source } : {}),
    url: url ?? process.env.TUT_HUB_URL ?? DEFAULT_HUB_URL,
  };
}

function parsePrune(args: readonly string[]): ParsedArgs {
  const t = tokenize(args, { values: new Set(["by", "reason", "archive", "url"]) });
  if ("error" in t) return { command: "usage", error: t.error };
  const extra = extraPositionalError(t, 1);
  if (extra !== undefined) return { command: "usage", error: extra };
  const taskId = t.positionals[0];
  if (!taskId?.trim()) return { command: "usage", error: "prune requires a task_id" };
  const by = requireStr(t, "by");
  if ("error" in by) return { command: "usage", error: by.error };
  const reason = requireStr(t, "reason");
  if ("error" in reason) return { command: "usage", error: reason.error };
  if (!by.value.trim() || !reason.value.trim()) return { command: "usage", error: "--by and --reason must be non-empty" };
  const archive = strFlag(t, "archive");
  if (archive !== undefined && !archive.trim()) return { command: "usage", error: "--archive must be a non-empty directory path" };
  return {
    command: "prune", task_id: taskId, by: by.value, reason: reason.value,
    ...(archive !== undefined ? { archive: path.resolve(archive) } : {}),
    url: strFlag(t, "url") ?? process.env.TUT_HUB_URL ?? DEFAULT_HUB_URL,
  };
}

function parseDecide(args: readonly string[]): ParsedArgs {
  const t = tokenize(args, { values: new Set(["decision", "by", "reason", "url"]) });
  if ("error" in t) return { command: "usage", error: t.error };
  const extra = extraPositionalError(t, 1);
  if (extra !== undefined) return { command: "usage", error: extra };
  const taskId = t.positionals[0];
  if (taskId === undefined) return { command: "usage", error: "decide requires a task_id" };
  const decision = strFlag(t, "decision");
  if (decision !== "approve" && decision !== "reject" && decision !== "close") {
    return { command: "usage", error: `--decision must be approve|reject|close, got: ${decision ?? "(missing)"}` };
  }
  const by = requireStr(t, "by");
  if ("error" in by) return { command: "usage", error: by.error };
  const reason = strFlag(t, "reason");
  const url = strFlag(t, "url");
  return {
    command: "decide",
    task_id: taskId,
    decision,
    by: by.value,
    ...(reason !== undefined ? { reason } : {}),
    ...(url !== undefined ? { url } : {}),
  };
}

function parseAck(args: readonly string[]): ParsedArgs {
  const t = tokenize(args, { values: new Set(["note", "url"]) });
  if ("error" in t) return { command: "usage", error: t.error };
  const extra = extraPositionalError(t, 1);
  if (extra !== undefined) return { command: "usage", error: extra };
  const taskId = t.positionals[0];
  if (taskId === undefined) return { command: "usage", error: "ack requires a task_id" };
  // An explicitly empty --note ("--note ''" or "--note=") is a missing value:
  // the ack record's body must be a real note or the stable default — never "".
  if (t.flags.has("note") && (t.flags.get("note") ?? "").length === 0) {
    return { command: "usage", error: "--note requires a non-empty value" };
  }
  const note = strFlag(t, "note");
  const url = strFlag(t, "url");
  return { command: "ack", task_id: taskId, ...(note !== undefined ? { note } : {}), ...(url !== undefined ? { url } : {}) };
}

function parseAssign(args: readonly string[]): ParsedArgs {
  // Everything after the role belongs to the command value. This is
  // intentionally not passed through the TUT flag tokenizer: an unquoted
  // `--model` must be an agent argument, while the documented quoted form
  // remains equivalent.
  const role = args[0];
  if (typeof role !== "string" || !/^[a-z][a-z0-9_-]*$/.test(role)) {
    return { command: "usage", error: `role must be an identifier, got: ${role ?? "(missing)"}` };
  }
  const command = args.slice(1);
  if (command.length === 0) {
    return { command: "usage", error: "assign requires an agent name" };
  }
  try {
    return { command: "assign", role: role as string, agent: parseAgentInvocation(command, "assign command") };
  } catch (e) {
    const message = e instanceof AgentCommandError ? e.message : "invalid command";
    return { command: "usage", error: `assign command is invalid: ${message}` };
  }
}

function parseUp(args: readonly string[]): ParsedArgs {
  const t = tokenize(args, { values: new Set(["url", "event-port", "root"]), bools: new Set(["dry-run", "adopt"]) });
  if ("error" in t) return { command: "usage", error: t.error };
  const extra = extraPositionalError(t, 0);
  if (extra !== undefined) return { command: "usage", error: extra };
  const parsedEventPort = positiveIntFlag(t, "event-port");
  const eventPortErr = flagError(parsedEventPort);
  if (eventPortErr !== undefined) return { command: "usage", error: eventPortErr };
  const url = strFlag(t, "url");
  const eventPort = flagValue(parsedEventPort);
  const root = strFlag(t, "root");
  return {
    command: "up",
    dryRun: t.bools.has("dry-run"),
    ...(t.bools.has("adopt") ? { adopt: true } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(eventPort !== undefined ? { eventPort } : {}),
    ...(root !== undefined ? { root } : {}),
  };
}

/** `tut down [--root <dir>]` — parse the service stop request;
 *  the power entry handles support checks and refusal diagnostics. */
function parseDown(args: readonly string[]): ParsedArgs {
  const t = tokenize(args, { values: new Set(["root"]), bools: new Set() });
  if ("error" in t) return { command: "usage", error: t.error };
  const extra = extraPositionalError(t, 0);
  if (extra !== undefined) return { command: "usage", error: extra };
  const root = strFlag(t, "root");
  return { command: "down", ...(root !== undefined ? { root } : {}) };
}

/** The roles that ship a skill file (declared by the builtin machine in the package). */
export const SKILL_ROLES = SKILL_ORDER;
export type SkillRole = (typeof SKILL_ROLES)[number];

function parseSkill(args: readonly string[]): ParsedArgs {
  const t = tokenize(args, { values: new Set(["task", "url"]), bools: new Set() });
  if ("error" in t) return { command: "usage", error: t.error };
  const extra = extraPositionalError(t, 1);
  if (extra !== undefined) return { command: "usage", error: extra };
  const role = t.positionals[0];
  if (role === undefined) return { command: "usage", error: `skill requires a role: ${SKILL_ROLES.join(" | ")}` };
  if (!strFlag(t, "task") && !(SKILL_ROLES as readonly string[]).includes(role)) {
    return { command: "usage", error: `skill role must be ${SKILL_ROLES.join(" | ")}, got: ${role}` };
  }
  return { command: "skill", role, ...(strFlag(t, "task") ? { task_id: strFlag(t, "task")! } : {}), ...(strFlag(t, "url") ? { url: strFlag(t, "url")! } : {}) };
}

function parseStats(args: readonly string[]): ParsedArgs {
  const t = tokenize(args, { values: new Set(["root"]), bools: JSON_BOOLS });
  if ("error" in t) return { command: "usage", error: t.error };
  return { command: "stats", root: strFlag(t, "root") ?? path.join(process.env.TUT_HUB_ROOT ?? ".", ".context-hub"),
    tasks: t.positionals, json: t.bools.has("json") };
}

function parseInit(args: readonly string[]): ParsedArgs {
  const t = tokenize(args, { values: new Set(), bools: new Set() });
  if ("error" in t) return { command: "usage", error: t.error };
  const extra = extraPositionalError(t, 0);
  if (extra !== undefined) return { command: "usage", error: extra };
  return { command: "init" };
}

/**
 * After recognizing the public shorthand, internal launcher arguments bypass
 * the public tokenizer: after task_id and role, every remaining token belongs
 * to the agent route and must reach the legacy-route parser unchanged.
 */
function parseLaunch(args: readonly string[]): ParsedArgs {
  // The public shorthand follows start-next. Explicit role/route arguments,
  // cleanup and serialized internal invocations retain the permanent door.
  const shorthand = parseStartNext(args);
  if (shorthand.command === 'start-next') return shorthand;
  return { command: "launch", args: [...args] };
}

function parseResume(args: readonly string[]): ParsedArgs {
  // `tut resume <run-id> [instruction]` — the instruction is ONE string;
  // `--` guards instructions that start with a hyphen.
  const divider = args.indexOf('--');
  const head = divider === -1 ? args : args.slice(0, divider);
  const tail = divider === -1 ? [] : args.slice(divider + 1);
  const t = tokenize(head, { values: new Set(), bools: new Set(['fix-preflight']) });
  if ('error' in t) {
    const hint = head.some(a => a.startsWith('-')) ? ' (an instruction starting with - must follow --)' : '';
    return { command: 'usage', error: `${t.error}${hint}` };
  }
  if (divider !== -1 && t.positionals.length > 1) return { command: 'usage', error: `unexpected argument: ${t.positionals[1]}` };
  if (tail.length > 1) return { command: 'usage', error: `unexpected argument: ${tail[1]}` };
  const positionals = [...t.positionals, ...tail];
  if (positionals.length > 2) return { command: 'usage', error: `unexpected argument: ${positionals[2]}` };
  const runId = positionals[0];
  if (runId === undefined) return { command: 'usage', error: 'resume requires a run-id' };
  const instruction = positionals[1];
  if (instruction !== undefined && instruction.length === 0) return { command: 'usage', error: 'resume instruction must be non-empty when given' };
  if (instruction === undefined && divider !== -1) return { command: 'usage', error: 'resume instruction required after --' };
  return { command: 'resume', run_id: runId, ...(instruction !== undefined ? { instruction } : {}), fixPreflight: t.bools.has('fix-preflight') };
}

function parseLiveView(args: readonly string[]): ParsedArgs {
  const t = tokenize(args, { values: new Set(['layout']) });
  if ('error' in t) return { command: 'usage', error: t.error };
  const extra = extraPositionalError(t, 0);
  if (extra !== undefined) return { command: 'usage', error: extra };
  const layout = requireStr(t, 'layout');
  if ('error' in layout) return { command: 'usage', error: layout.error };
  return { command: 'live-view', layout: layout.value };
}

function parseProcessCommand(command: 'run' | 'ps' | 'attach' | 'stop' | 'repair-run', args: string[]): ParsedArgs {
  const divider = args.indexOf('--');
  if (command === 'run' && divider === -1) return { command: 'usage', error: 'run requires -- before command argv' };
  const t = tokenize(command === 'run' ? args.slice(0, divider) : args, {
    values: new Set(command === 'run' ? ['task'] : []), bools: new Set([...(command === 'ps' ? ['json'] : []), ...(command === 'run' ? ['fix-preflight'] : [])]),
  });
  if ('error' in t) return { command: 'usage', error: t.error };
  const expected = command === 'attach' || command === 'stop' || command === 'repair-run' ? 1 : 0;
  const extra = extraPositionalError(t, expected);
  if (extra) return { command: 'usage', error: extra };
  if (command === 'run') {
    const argv = args.slice(divider + 1); const task_id = strFlag(t, 'task');
    if (!argv[0] || task_id === '') return { command: 'usage', error: 'run requires executable and nonempty --task if supplied' };
    return { command, argv, ...(task_id !== undefined ? { task_id } : {}), fixPreflight: t.bools.has('fix-preflight') };
  }
  if (command === 'ps') return { command, json: t.bools.has('json') };
  if (!t.positionals[0]) return { command: 'usage', error: `${command} requires run-id` };
  return { command, run_id: t.positionals[0] };
}

/** Pure: argv (without node/script) → parsed command, or a usage result. */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-v")) return { command: "version" };
  const args = [...argv];
  const first = args.shift();
  if (first === undefined) return { command: "usage" };
  const rest = args;
  switch (first) {
    case "repair": {
      const [kind, ...repairArgs] = rest;
      if (kind === 'run') return parseProcessCommand('repair-run', repairArgs);
      if (kind === 'meta') return parseRepairMeta(repairArgs);
      if (kind === 'record') return parseRecoverRecord(repairArgs);
      return { command: 'usage', error: 'repair requires run|meta|record' };
    }
    case "help": {
      const t = tokenize(rest, { values: new Set(), bools: new Set(['all']) });
      if ('error' in t) return { command: 'usage', error: t.error };
      const extra = extraPositionalError(t, 0);
      return extra ? { command: 'usage', error: extra } : { command: 'help', all: t.bools.has('all') };
    }
    case "worker": {
      // Restrict the namespace to agent record/observation APIs; human
      // decisions and task creation retain their initiating-side entries.
      if (!['publish', 'read', 'list', 'watch', 'skill'].includes(rest[0] ?? '')) {
        return { command: 'usage', error: 'worker requires publish|read|list|watch|skill' };
      }
      return parseArgs(rest);
    }
    case "agent": {
      if ((rest[0] === "add" || rest[0] === "setup") && /^[a-z][a-z0-9-]{0,63}$/u.test(rest[1] ?? "")) {
        const from = rest[2] === "--from" && rest.length === 4 ? rest[3]
          : rest[2]?.startsWith("--from=") && rest.length === 3 ? rest[2].slice(7) : undefined;
        if (from) return rest[0] === "add" ? { command: "agent", action: "add", id: rest[1]!, from } : { command: "agent", action: "setup", id: rest[1]!, from };
      }
      if (rest.length === 2 && (rest[0] === "probe" || rest[0] === "setup") && /^[a-z][a-z0-9-]{0,63}$/u.test(rest[1] ?? "")) {
        return { command: "agent", action: rest[0], id: rest[1]! };
      }
      const add = rest[0] === "add" && rest[2]?.startsWith("--prompt=")
        ? [...rest.slice(0, 2), "--prompt", rest[2].slice("--prompt=".length), ...rest.slice(3)]
        : rest;
      // All words after -- are the actual fixed argv; no flag guessing or shell expansion.
      if (add[0] === "add" && /^[a-z][a-z0-9-]{0,63}$/u.test(add[1] ?? "") && add[2] === "--prompt" && add[4] === "--" && add.length > 5) {
        try {
          const prompt = add[3] === "stdin" ? { kind: "stdin" } : /^argv:\d+$/u.test(add[3] ?? "") ? { kind: "argv", index: Number(add[3]!.slice(5)) } : {};
          const binding = parseAgentBinding({ executable: add[5], args: add.slice(6), prompt });
          return { command: "agent", action: "add", id: add[1]!, binding };
        } catch (error) { return { command: "usage", error: (error as Error).message }; }
      }
      return { command: "usage", error: "expected: tut agent add <id> --from <file|-> | tut agent setup <id> [--from <file|->] | tut agent probe <id>" };
    }
    case "run": case "ps": case "attach": case "stop": case "repair-run": return parseProcessCommand(first, rest);
    case "resume": return parseResume(rest);
    case "live-view": return parseLiveView(rest);
    case "mcp": return rest.length === 0 ? { command: "mcp" } : { command: "usage", error: "mcp takes no arguments; configure TUT_HUB_ROOT / TUT_HUB_URL via env" };
    case "serve": return parseServe(rest);
    case "notify": return parseNotify(rest);
    case "mode": return parseMode(rest);
    case "config": return parseConfig(rest);
    case "start-next": return parseStartNext(rest);
    case "launch": return parseLaunch(rest);
    case "watch": return parseWatch(rest);
    case "create": return parseCreate(rest);
    case "publish": return parsePublish(rest);
    case "read": return parseRead(rest);
    case "list": return parseList(rest);
    case "status": return parseStatus(rest);
    case "stats": return parseStats(rest);
    case "doctor": return parseDoctor(rest);
    case "repair-meta": return parseRepairMeta(rest);
    case "recover-record": return parseRecoverRecord(rest);
    case "prune": return parsePrune(rest);
    case "decide": return parseDecide(rest);
    case "ack": return parseAck(rest);
    case "assign": return parseAssign(rest);
    case "up": return parseUp(rest);
    case "down": return parseDown(rest);
    case "workflow": {
      const action = rest[0];
      if (action !== 'freeze-existing' && action !== 'relocate-snapshots') return { command: 'usage', error: 'workflow requires freeze-existing or relocate-snapshots' };
      const t = tokenize(rest.slice(1), { values: new Set(action === 'freeze-existing' ? ['url'] : ['url', 'to', 'task']), bools: new Set(action === 'freeze-existing' ? [] : ['dry-run']) });
      if ('error' in t) return { command: 'usage', error: t.error };
      if (t.positionals.length) return { command: 'usage', error: 'unexpected workflow arguments' };
      const url = strFlag(t, 'url') ?? DEFAULT_HUB_URL;
      if (action === 'freeze-existing') return { command: 'workflow', action, url };
      const to = strFlag(t, 'to');
      if (to !== 'refs' && to !== 'inline') return { command: 'usage', error: 'relocate-snapshots requires --to refs|inline' };
      const task = strFlag(t, 'task');
      return { command: 'workflow', action, to, dry_run: t.bools.has('dry-run'), ...(task !== undefined ? { task_id: task } : {}), url };
    }
    case "skill": return parseSkill(rest);
    case "init": return parseInit(rest);
    default: return { command: "usage", error: `unknown command: ${first}` };
  }
}
