/** Self-contained protocol schema. Protocol leaves cannot import libraries.
 * Validation only observes input; skill loading belongs to Store. */
import { validateAgentRoute } from './agent-command.js';
import type { NormalizedWorkflowDeclaration } from './workflow.js';

type Path = (string | number)[];
export type WorkflowSchemaIssue =
  | { code: 'custom'; path: Path; message: string; reference?: string }
  | { code: 'unrecognized_keys'; path: Path; message: string; keys: string[] };

export class WorkflowSchemaError extends Error {
  constructor(readonly issues: WorkflowSchemaIssue[]) {
    super(issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('\n'));
    this.name = 'WorkflowSchemaError';
  }
}

type Result = { success: true; data: NormalizedWorkflowDeclaration }
  | { success: false; error: WorkflowSchemaError };
type ObjectValue = Record<string, unknown>;
type IssueReporter = (path: Path, message: string, reference?: string) => void;
const reserved = new Set(['__proto__', 'prototype', 'constructor']);
const verdicts = ['pass', 'blocked_external', 'fail_code', 'fail_design'];

function isObjectValue(value: unknown): value is ObjectValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateJsonShape(
  value: unknown,
  path: Path,
  report: IssueReporter,
  active = new Set<object>(),
): void {
  if (value === null || typeof value !== 'object') return;
  if (active.has(value)) {
    report(path, 'cyclic object is not JSON');
    return;
  }
  if (!Array.isArray(value) && ![null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    report(path, 'expected a plain JSON object');
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      if (!Object.hasOwn(value, index)) report([...path, index], 'sparse arrays are not JSON');
    }
  }
  active.add(value);
  for (const key of Object.keys(value)) {
    if (reserved.has(key)) report([...path, key], 'reserved object key');
    validateJsonShape((value as ObjectValue)[key], [...path, key], report, active);
  }
  active.delete(value);
}

/** Primitive readers collect issues while preserving the original field order. */
function createReader(issues: WorkflowSchemaIssue[], report: IssueReporter) {
  function object(value: unknown, path: Path, fields: readonly string[]): ObjectValue {
    if (!isObjectValue(value)) {
      report(path, 'expected an object');
      return {};
    }
    const keys = Object.keys(value).filter(key => !fields.includes(key));
    if (keys.length) {
      issues.push({ code: 'unrecognized_keys', path, keys, message: 'unknown field' });
    }
    return value;
  }

  function text(value: unknown, path: Path): string {
    if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
      report(path, 'expected nonblank text without NUL');
      return '';
    }
    return value;
  }

  function id(value: unknown, path: Path, role = false): string {
    const identifier = text(value, path);
    // Catalog IDs use URI encoding. Report malformed UTF-16 at its input path.
    try {
      encodeURIComponent(identifier);
    } catch {
      report(path, 'identifier contains an unpaired UTF-16 surrogate', identifier);
    }
    const invalidRole = role && (!/^[a-z][a-z0-9_-]*$/u.test(identifier) ||
      identifier === 'human' || identifier === 'host');
    if (reserved.has(identifier) || invalidRole) {
      report(path, role ? 'invalid or reserved role identifier' : 'reserved identifier');
    }
    return identifier;
  }

  function literal(value: unknown, allowed: readonly unknown[], path: Path): void {
    if (!allowed.includes(value)) report(path, `expected one of ${allowed.join(', ')}`);
  }

  function array<T>(
    value: unknown,
    path: Path,
    item: (value: unknown, path: Path) => T,
    nonempty = false,
    unique = true,
  ): T[] {
    if (!Array.isArray(value)) {
      report(path, 'expected an array');
      return [];
    }
    if (nonempty && !value.length) report(path, 'array must not be empty');
    const seen = new Set<string>();
    return value.map((entry, index) => {
      const result = item(entry, [...path, index]);
      const key = JSON.stringify(result);
      if (unique && seen.has(key)) report([...path, index], 'duplicate entry');
      seen.add(key);
      return result;
    });
  }

  function route(value: unknown, path: Path) {
    if (isObjectValue(value)) object(value, path, ['agent', 'args']);
    try {
      return validateAgentRoute(value);
    } catch (error) {
      report(path, (error as Error).message);
      return '';
    }
  }

  return { object, text, id, literal, array, route, report };
}

type SchemaReader = ReturnType<typeof createReader>;

function readWorkNode(reader: SchemaReader, value: unknown, path: Path): ObjectValue {
  const node = reader.object(value, path, ['kind', 'role', 'deliver', 'next', 'references']);
  const deliver = reader.array(node.deliver, [...path, 'deliver'], (value, path) => {
    reader.literal(value, ['design', 'code_changes', 'revision'], path);
    return value;
  }, true);
  const supportedDeliveries = ['design', 'code_changes', 'revision', 'code_changes,revision'];
  if (!supportedDeliveries.includes(deliver.join(','))) {
    reader.report([...path, 'deliver'], 'unsupported delivery combination');
  }
  let references;
  if (node.references !== undefined) {
    references = reader.array(node.references, [...path, 'references'], (value, path) => {
      const reference = reader.object(value, path, ['role', 'deliver']);
      reader.literal(reference.deliver, ['design'], [...path, 'deliver']);
      return { role: reader.id(reference.role, [...path, 'role'], true), deliver: 'design' };
    });
  }
  return {
    kind: 'work',
    role: reader.id(node.role, [...path, 'role'], true),
    deliver,
    next: reader.id(node.next, [...path, 'next']),
    ...(references === undefined ? {} : { references }),
  };
}

function readReviewOutcomes(reader: SchemaReader, value: unknown, path: Path): ObjectValue {
  const outcomes = reader.object(value, path, verdicts);
  return Object.fromEntries(verdicts.map(verdict => {
    const destination = outcomes[verdict];
    const outcomePath = [...path, verdict];
    if (verdict.startsWith('fail_') && isObjectValue(destination)) {
      const human = reader.object(destination, outcomePath, ['human']);
      return [verdict, { human: reader.id(human.human, [...outcomePath, 'human']) }];
    }
    return [verdict, reader.id(destination, outcomePath)];
  }));
}

function readReviewNode(reader: SchemaReader, value: unknown, path: Path): ObjectValue {
  const node = reader.object(value, path, [
    'kind', 'role', 'after', 'review_of', 'read_reviews', 'outcomes', 'withdraw',
  ]);
  const reviewOf = node.review_of === undefined ? 'delivery' : node.review_of;
  reader.literal(reviewOf, ['delivery', 'previous_review'], [...path, 'review_of']);
  const outcomes = readReviewOutcomes(reader, node.outcomes, [...path, 'outcomes']);
  const withdraw = node.withdraw === undefined
    ? undefined : reader.object(node.withdraw, [...path, 'withdraw'], ['role', 'to']);
  return {
    kind: 'review',
    role: reader.id(node.role, [...path, 'role'], true),
    after: reader.array(node.after, [...path, 'after'], reader.id, true),
    review_of: reviewOf,
    read_reviews: node.read_reviews === undefined
      ? [] : reader.array(node.read_reviews, [...path, 'read_reviews'], reader.id),
    outcomes,
    ...(withdraw === undefined ? {} : {
      withdraw: {
        role: reader.id(withdraw.role, [...path, 'withdraw', 'role'], true),
        to: reader.id(withdraw.to, [...path, 'withdraw', 'to']),
      },
    }),
  };
}

function readGateNode(reader: SchemaReader, value: unknown, path: Path): ObjectValue {
  const node = reader.object(value, path, ['kind', 'approve', 'reject']);
  return {
    kind: 'gate',
    approve: reader.id(node.approve, [...path, 'approve']),
    reject: reader.id(node.reject, [...path, 'reject']),
  };
}

function readNode(reader: SchemaReader, value: unknown, path: Path): ObjectValue {
  const raw = isObjectValue(value) ? value : {};
  if (raw.kind === 'work') return readWorkNode(reader, value, path);
  if (raw.kind === 'review') return readReviewNode(reader, value, path);
  if (raw.kind === 'gate') return readGateNode(reader, value, path);
  if (raw.kind === 'closed') {
    reader.object(value, path, ['kind']);
    return { kind: 'closed' };
  }
  reader.report([...path, 'kind'], 'expected work, review, gate or closed');
  return {};
}

function readNodeMap(reader: SchemaReader, value: unknown, path: Path): ObjectValue {
  const nodes: ObjectValue = {};
  if (!isObjectValue(value)) {
    reader.report(path, 'expected a node map');
  } else {
    const entries = Object.entries(value);
    if (!entries.length) reader.report(path, 'node map must not be empty');
    for (const [key, node] of entries) {
      reader.id(key, [...path, key]);
      nodes[key] = readNode(reader, node, [...path, key]);
    }
  }
  return nodes;
}

function readRole(reader: SchemaReader, value: unknown, path: Path) {
  const role = reader.object(value, path, ['id', 'name', 'skill', 'default_route']);
  return {
    id: reader.id(role.id, [...path, 'id'], true),
    name: reader.text(role.name, [...path, 'name']),
    skill: reader.text(role.skill, [...path, 'skill']),
    default_route: reader.route(role.default_route, [...path, 'default_route']),
  };
}

function readFlow(reader: SchemaReader, value: unknown, path: Path) {
  const flow = reader.object(value, path, ['id', 'start', 'exception_gate', 'nodes']);
  const nodes = readNodeMap(reader, flow.nodes, [...path, 'nodes']);
  return {
    id: reader.id(flow.id, [...path, 'id']),
    start: reader.id(flow.start, [...path, 'start']),
    exception_gate: reader.id(flow.exception_gate, [...path, 'exception_gate']),
    nodes,
  };
}

function validateUniqueIds(
  reader: SchemaReader,
  name: string,
  entries: { id: string }[],
): void {
  const seen = new Set<string>();
  entries.forEach((entry, index) => {
    if (seen.has(entry.id)) reader.report([name, index, 'id'], 'duplicate identifier');
    seen.add(entry.id);
  });
}

function safeParse(value: unknown): Result {
  const issues: WorkflowSchemaIssue[] = [];
  const report: IssueReporter = (path, message, reference) => issues.push({
    code: 'custom', path, message, ...(reference === undefined ? {} : { reference }),
  });
  validateJsonShape(value, [], report);
  if (issues.length) return { success: false, error: new WorkflowSchemaError(issues) };

  const reader = createReader(issues, report);
  const raw = reader.object(value, [], ['protocol_version', 'id', 'roles', 'flows']);
  reader.literal(raw.protocol_version, [1], ['protocol_version']);
  const roles = reader.array(raw.roles, ['roles'], (value, path) =>
    readRole(reader, value, path), true, false);
  const flows = reader.array(raw.flows, ['flows'], (value, path) =>
    readFlow(reader, value, path), true, false);
  validateUniqueIds(reader, 'roles', roles);
  validateUniqueIds(reader, 'flows', flows);
  const parsed = { protocol_version: 1, id: reader.id(raw.id, ['id']), roles, flows };
  if (issues.length) return { success: false, error: new WorkflowSchemaError(issues) };
  return { success: true, data: parsed as NormalizedWorkflowDeclaration };
}

/** Structural schema only; reference and graph checks follow in Hub. */
export const workflowDeclarationSchema = {
  safeParse,
  parse(value: unknown): NormalizedWorkflowDeclaration {
    const result = safeParse(value);
    if (!result.success) throw result.error;
    return result.data;
  },
};

export function normalizeWorkflowDeclaration(value: unknown): NormalizedWorkflowDeclaration {
  return workflowDeclarationSchema.parse(value);
}
