import { workflowDeclarationSchema } from '../protocol/workflow-schema.js';
import type {
  NormalizedWorkflowDeclaration,
  WorkflowDiagnostic,
  WorkflowNode,
  WorkflowPosition,
} from '../protocol/workflow.js';

export class WorkflowCompileError extends Error {
  constructor(readonly diagnostics: readonly WorkflowDiagnostic[]) {
    super(diagnostics.map(diagnostic =>
      `${diagnostic.path}: ${diagnostic.reason}${diagnostic.reference ? ` (${diagnostic.reference})` : ''}`)
      .join('\n'));
    this.name = 'WorkflowCompileError';
  }
}

export const pointer = (parts: readonly (string | number)[]) => '/' + parts.map(part =>
  String(part).replace(/~/g, '~0').replace(/\//g, '~1')).join('/');

type DeclaredFlow = NormalizedWorkflowDeclaration['flows'][number];
type DeclaredNode = DeclaredFlow['nodes'][string];
type WorkNode = Extract<DeclaredNode, { kind: 'work' }>;
type ReviewNode = Extract<DeclaredNode, { kind: 'review' }>;
type DiagnosticReporter = (
  code: WorkflowDiagnostic['code'],
  path: string,
  reason: string,
  reference?: string,
) => void;
type RoleReporter = (role: string, path: string) => void;

interface ReviewAncestry {
  reviews: Set<string>;
  work: Set<string>;
  rooted: boolean;
}

function parseDeclaration(value: unknown): NormalizedWorkflowDeclaration {
  const parsed = workflowDeclarationSchema.safeParse(value);
  if (!parsed.success) {
    const diagnostics = parsed.error.issues.flatMap(issue => {
      if (issue.code === 'unrecognized_keys') {
        return issue.keys.map(key => ({
          code: 'STRUCTURE' as const,
          path: pointer([...issue.path, key]),
          reference: key,
          reason: 'unknown field',
        }));
      }
      return [{
        code: 'STRUCTURE' as const,
        path: pointer(issue.path),
        reason: issue.message,
        ...(issue.reference !== undefined ? { reference: issue.reference } : {}),
      }];
    });
    throw new WorkflowCompileError(diagnostics);
  }
  return parsed.data as NormalizedWorkflowDeclaration;
}

function successfulDestinations(node: WorkflowNode): string[] {
  if (node.kind === 'work') return [node.next];
  if (node.kind === 'review') return [node.outcomes.pass as string];
  if (node.kind === 'gate') return [node.approve];
  return [];
}

function normalDestinations(node: WorkflowNode): string[] {
  if (node.kind === 'work') return [node.next];
  if (node.kind === 'review') {
    return [
      ...Object.values(node.outcomes).map(destination =>
        typeof destination === 'string' ? destination : destination.human),
      ...(node.withdraw ? [node.withdraw.to] : []),
    ];
  }
  if (node.kind === 'gate') return [node.approve, node.reject];
  return [];
}

/** Canonical node order and graph lookups shared by all validation passes. */
function createFlowGraph(flow: DeclaredFlow, index: number, report: DiagnosticReporter) {
  flow.nodes = Object.fromEntries(Object.entries(flow.nodes).sort(([left], [right]) => {
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  }));
  const nodes = flow.nodes;
  const entries = Object.entries(nodes);
  const base = pointer(['flows', index]);
  const has = (id: string) => Object.hasOwn(nodes, id);
  const nodeAt = (id: string) => has(id) ? nodes[id] : undefined;

  function requireNode(id: string, path: string, kind?: WorkflowNode['kind']) {
    const node = nodeAt(id);
    if (!node || (kind && node.kind !== kind)) {
      const reason = kind ? `must reference a ${kind} node` : 'unknown node';
      report('REFERENCE', path, reason, id);
    }
    return node;
  }

  function incoming(id: string): string[] {
    return entries.filter(([, node]) =>
      (node.kind === 'work' || node.kind === 'review') &&
      successfulDestinations(node).includes(id)).map(([position]) => position);
  }

  function ancestors(id: string, seen = new Set<string>()): ReviewAncestry {
    if (seen.has(id)) return { reviews: new Set(), work: new Set(), rooted: false };
    const node = nodeAt(id);
    if (node?.kind === 'work') {
      return { reviews: new Set(), work: new Set([id]), rooted: true };
    }
    if (node?.kind !== 'review') {
      return { reviews: new Set(), work: new Set(), rooted: false };
    }
    const nextSeen = new Set([...seen, id]);
    const predecessors = incoming(id);
    const ancestry: ReviewAncestry = {
      reviews: new Set(), work: new Set(), rooted: predecessors.length > 0,
    };
    for (const predecessor of predecessors) {
      const previous = ancestors(predecessor, nextSeen);
      if (nodeAt(predecessor)?.kind === 'review') ancestry.reviews.add(predecessor);
      previous.reviews.forEach(review => ancestry.reviews.add(review));
      previous.work.forEach(work => ancestry.work.add(work));
      ancestry.rooted &&= previous.rooted;
    }
    return ancestry;
  }

  return { flow, index, base, nodes, entries, has, nodeAt, requireNode, incoming, ancestors };
}

type FlowGraph = ReturnType<typeof createFlowGraph>;

function validateFlowEndpoints(graph: FlowGraph, report: DiagnosticReporter): void {
  const closed = graph.entries.filter(([, node]) => node.kind === 'closed');
  if (closed.length !== 1) {
    report('STRUCTURE', `${graph.base}/nodes`, 'exactly one closed node is required');
  }
  const start = graph.requireNode(graph.flow.start, `${graph.base}/start`);
  if (start?.kind === 'review') {
    report('REFERENCE', `${graph.base}/start`,
      'initial review has no preceding work delivery or predecessor review', graph.flow.start);
  }
  graph.requireNode(graph.flow.exception_gate, `${graph.base}/exception_gate`, 'gate');
}

function validateWorkNode(
  graph: FlowGraph,
  path: string,
  position: string,
  node: WorkNode,
  report: DiagnosticReporter,
  recordRole: RoleReporter,
): void {
  const target = graph.requireNode(node.next, `${path}/next`);
  if (target?.kind === 'closed') {
    report('PROGRESS', `${path}/next`, 'delivery must pass through an approval gate', node.next);
  }
  node.references?.forEach((reference, index) => {
    recordRole(reference.role, `${path}/references/${index}/role`);
    if (node.deliver.includes('design')) {
      report('REFERENCE', `${path}/references/${index}`,
        'reference design cannot shadow normal delivery', position);
    }
  });
}

function validateReviewPredecessors(
  graph: FlowGraph,
  path: string,
  position: string,
  node: ReviewNode,
  report: DiagnosticReporter,
): ReviewAncestry {
  const actual = graph.incoming(position);
  const declared = [...node.after].sort();
  if (JSON.stringify(actual) !== JSON.stringify(declared)) {
    report('REFERENCE', `${path}/after`,
      'after must equal normal delivery predecessors', actual.join(','));
  }
  node.after.forEach((predecessor, index) => {
    const source = graph.requireNode(predecessor, `${path}/after/${index}`);
    if (source && source.kind !== 'work' && source.kind !== 'review') {
      report('REFERENCE', `${path}/after/${index}`,
        'predecessor must deliver work or review', predecessor);
    }
  });
  const chain = graph.ancestors(position);
  if (!chain.rooted) {
    report('REFERENCE', `${path}/after`,
      'every continuous review chain must be rooted in a work delivery', position);
  }
  return chain;
}

function validateReviewReading(
  graph: FlowGraph,
  path: string,
  position: string,
  node: ReviewNode,
  chain: ReviewAncestry,
  report: DiagnosticReporter,
): void {
  node.read_reviews.forEach((review, index) => {
    graph.requireNode(review, `${path}/read_reviews/${index}`, 'review');
    if (review === position || !chain.reviews.has(review)) {
      report('REFERENCE', `${path}/read_reviews/${index}`,
        'read_reviews must name an earlier review in this chain', review);
    }
  });
  if (node.review_of === 'previous_review') {
    node.after.forEach(predecessor => {
      if (graph.nodeAt(predecessor)?.kind !== 'review' ||
        !node.read_reviews.includes(predecessor)) {
        report('REFERENCE', `${path}/review_of`,
          'previous_review requires every direct predecessor to be an explicitly readable review',
          predecessor);
      }
    });
  }
}

function validateReviewOutcomes(
  graph: FlowGraph,
  path: string,
  node: ReviewNode,
  report: DiagnosticReporter,
): void {
  if (node.outcomes.pass !== node.outcomes.blocked_external) {
    report('REFERENCE', `${path}/outcomes/blocked_external`,
      'success outcomes must have the same destination');
  }
  for (const [verdict, destination] of Object.entries(node.outcomes)) {
    const targetId = typeof destination === 'string' ? destination : destination.human;
    const target = graph.requireNode(targetId, `${path}/outcomes/${verdict}`);
    if (verdict === 'pass' || verdict === 'blocked_external') {
      if (target?.kind === 'closed') {
        report('PROGRESS', `${path}/outcomes/${verdict}`,
          'successful review must pass through an approval gate', targetId);
      }
    } else if (typeof destination === 'object') {
      if (target?.kind !== 'gate' || targetId !== graph.flow.exception_gate) {
        report('REFERENCE', `${path}/outcomes/${verdict}/human`,
          'human outcome must use exception_gate', targetId);
      }
    } else {
      const requiredDelivery = verdict === 'fail_design' ? 'design' : 'revision';
      if (target?.kind !== 'work' || !target.deliver.includes(requiredDelivery)) {
        report('REFERENCE', `${path}/outcomes/${verdict}`,
          'failure requires the corresponding work delivery or an explicit human route', targetId);
      }
    }
  }
}

function validateWithdrawal(
  graph: FlowGraph,
  path: string,
  node: ReviewNode,
  chain: ReviewAncestry,
  report: DiagnosticReporter,
  recordRole: RoleReporter,
): void {
  if (!node.withdraw) return;
  recordRole(node.withdraw.role, `${path}/withdraw/role`);
  const target = graph.requireNode(node.withdraw.to, `${path}/withdraw/to`, 'work');
  if (target?.kind === 'work' &&
    (target.role !== node.withdraw.role || !target.deliver.includes('revision'))) {
    report('REFERENCE', `${path}/withdraw/to`,
      'withdraw target must support revision by its author', node.withdraw.to);
  }
  for (const source of chain.work) {
    if ((graph.nodes[source] as { role: string }).role !== node.withdraw.role) {
      report('REFERENCE', `${path}/withdraw/role`,
        'withdraw author must own every possible chain delivery', source);
    }
  }
}

function validatePosition(
  graph: FlowGraph,
  position: string,
  node: DeclaredNode,
  report: DiagnosticReporter,
  recordRole: RoleReporter,
): WorkflowPosition {
  const path = `${graph.base}/nodes/${pointer([position]).slice(1)}`;
  if (node.kind === 'work' || node.kind === 'review') {
    recordRole(node.role, `${path}/role`);
  }
  if (node.kind === 'work') {
    validateWorkNode(graph, path, position, node, report, recordRole);
  } else if (node.kind === 'review') {
    const chain = validateReviewPredecessors(graph, path, position, node, report);
    validateReviewReading(graph, path, position, node, chain, report);
    validateReviewOutcomes(graph, path, node, report);
    validateWithdrawal(graph, path, node, chain, report, recordRole);
    return {
      flow: graph.flow.id,
      position,
      node,
      delivery_sources: [...chain.work].sort(),
      review_ancestors: [...chain.reviews].sort(),
    };
  } else if (node.kind === 'gate') {
    graph.requireNode(node.approve, `${path}/approve`, 'closed');
    graph.requireNode(node.reject, `${path}/reject`, 'work');
  }
  return { flow: graph.flow.id, position, node, delivery_sources: [], review_ancestors: [] };
}

function validateReachability(graph: FlowGraph, report: DiagnosticReporter): void {
  const reachable = new Set<string>();
  function visit(position: string): void {
    if (reachable.has(position) || !graph.has(position)) return;
    reachable.add(position);
    normalDestinations(graph.nodes[position]!).forEach(visit);
  }
  visit(graph.flow.start);
  for (const [position, node] of graph.entries) {
    if (node.kind !== 'closed' && !reachable.has(position)) {
      report('REACHABILITY', pointer(['flows', graph.index, 'nodes', position]),
        'node is not normally reachable', position);
    }
  }
}

function validateProgress(graph: FlowGraph, report: DiagnosticReporter): void {
  const active = new Set<string>();
  const complete = new Set<string>();
  function hasApprovalPath(position: string): boolean {
    if (!graph.has(position)) return false;
    if (active.has(position)) {
      report('PROGRESS', pointer(['flows', graph.index, 'nodes', position]),
        'success cycle cannot be rescued by global close', position);
      return false;
    }
    if (complete.has(position)) return true;
    active.add(position);
    const node = graph.nodes[position]!;
    const next = successfulDestinations(node);
    const valid = node.kind === 'closed' || (next.length > 0 && next.every(hasApprovalPath));
    active.delete(position);
    if (valid) complete.add(position);
    return valid;
  }
  for (const [position, node] of graph.entries) {
    if (node.kind !== 'closed' && !hasApprovalPath(position)) {
      report('PROGRESS', pointer(['flows', graph.index, 'nodes', position]),
        'normal position needs a finite approval path', position);
    }
  }
}

/** Validate before lowering. No IO and no best-effort partially usable graph. */
export function validateWorkflow(value: unknown): {
  declaration: NormalizedWorkflowDeclaration;
  positions: WorkflowPosition[];
} {
  const diagnostics: WorkflowDiagnostic[] = [];
  const declaration = parseDeclaration(value);
  const roles = new Set(declaration.roles.map(role => role.id));
  const used = new Set<string>();
  const positions: WorkflowPosition[] = [];
  const report: DiagnosticReporter = (code, path, reason, reference) => {
    diagnostics.push({ code, path, reason, ...(reference === undefined ? {} : { reference }) });
  };
  const recordRole: RoleReporter = (role, path) => {
    if (!roles.has(role)) report('REFERENCE', path, 'unknown role', role);
    else used.add(role);
  };

  declaration.flows.forEach((flow, index) => {
    const graph = createFlowGraph(flow, index, report);
    validateFlowEndpoints(graph, report);
    for (const [position, node] of graph.entries) {
      positions.push(validatePosition(graph, position, node, report, recordRole));
    }
    validateReachability(graph, report);
    validateProgress(graph, report);
  });
  declaration.roles.forEach((role, index) => {
    if (!used.has(role.id)) {
      report('REFERENCE', pointer(['roles', index, 'id']), 'role is unused', role.id);
    }
  });
  if (diagnostics.length) throw new WorkflowCompileError(diagnostics);
  return { declaration, positions };
}
