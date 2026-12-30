import type { WorkflowSnapshot } from '../protocol/workflow.js';
import { matchStep, snapshotWaiting } from './state-machine.js';
import { WORKER_ROLES, formRole } from './role-catalog.js';
import {
  EXIT_ITEM_VERDICTS, type ContextRecord, type Flow, type SupportedFix, type Warning,
} from "../protocol/types.js";
import {
  EXIT_REVIEW_HEADING, SCOPE_REVIEW_HEADING, exitConditions, isPlaceholder, listItems, sections,
} from "../protocol/task-spec.js";
import { WAITING_FOR_BASE, waitingFor } from "./fold-rules.js";
import { foldOntoCursor, type FoldCursor } from "./state-machine.js";

type LintCode = "NON_CANONICAL_ROLE" | "REVIEW_EXIT_CONDITIONS_INCOMPLETE" |
  "REVIEW_SCOPE_SECTION_MISSING" | "EXPECTED_REVISION";
interface LintIssue {
  code: LintCode;
  role: string;
  root: number;
  last: number;
  round: number;
  requiredRef?: number;
}
export interface LintCursor extends FoldCursor {
  pendingFailDesign?: number;
  pendingRevisionPositions?: readonly string[];
  pending_since?: string | null;
  round_count?: number;
  /** Board run window: latest matching launch note, reset on status flips.
   * Absent only in the initial round before a matching launch. */
  current_round_started_at?: string;
  lintIssues?: LintIssue[];
}

function revisionContext(
  cursor: LintCursor,
  flow: Flow,
  record: ContextRecord,
  snapshot: WorkflowSnapshot | undefined,
) {
  const expectedPositions = snapshot
    ? Object.values(snapshot.ruleEffects).flat().filter(effect => effect.flow === flow)
      .flatMap(effect => effect.expected_revision ?? [])
    : ['implementing', 'revising'];
  const debtPositions = cursor.pendingRevisionPositions ?? expectedPositions;
  const debtReviews = snapshot?.catalog.positions.filter(position =>
    position.flow === flow &&
    position.node.kind === 'review' &&
    position.node.after.some(id => debtPositions.includes(id))) ??
    [];
  const withdrawalTargets = debtReviews.flatMap(position =>
    position.node.kind === 'review' && position.node.withdraw
      ? [position.node.withdraw.to]
      : []);
  const responsePositions = [...new Set([...debtPositions, ...withdrawalTargets])];
  const withdrawalRole = debtReviews.flatMap(position =>
    position.node.kind === 'review' && position.node.withdraw
      ? [position.node.withdraw.role]
      : [])[0];
  let revisionInstruction: string;
  if (snapshot) {
    const reviews = debtReviews.map(position => position.position).join('/');
    const role = withdrawalRole ?? record.role.toLowerCase();
    revisionInstruction = `若已在 ${reviews}，先追加 ${role} 非 ack note 收回交付；` +
      `在 ${responsePositions.join('/')} 追加 revision，不改写原记录。`;
  } else {
    revisionInstruction = `若已在 reviewing，先追加 ${formRole('withdrawal').id} 非 ack note 收回交付；` +
      '在 implementing/revising 追加 revision，不改写原记录。';
  }
  return { expectedPositions, responsePositions, revisionInstruction };
}

function pendingRevision(pending: number | undefined, positions: readonly string[] | undefined) {
  if (pending === undefined) return {};
  return {
    pendingFailDesign: pending,
    ...(positions ? { pendingRevisionPositions: positions } : {}),
  };
}

function pendingSince(
  current: LintCursor,
  next: FoldCursor,
  record: ContextRecord,
  flow: Flow,
  snapshot: WorkflowSnapshot | undefined,
): string | null {
  const humanGate = snapshot
    ? snapshot.states[flow]![next.status]!.human_gate
    : next.status === "pending_approval";
  if (!humanGate) return null;
  if (current.status === next.status) return current.pending_since ?? "unknown";
  return Number.isFinite(Date.parse(record.timestamp)) ? record.timestamp : "unknown";
}

/** Diagnostic overlay: the existing fold remains the only authority for status. */
export function foldWithLint(
  cursor: LintCursor,
  records: readonly ContextRecord[],
  flow: Flow,
  description = "",
  snapshot?: WorkflowSnapshot
) {
  let current: LintCursor = {
    ...cursor,
    pending_since: cursor.pending_since ?? null,
    round_count: cursor.round_count ?? 0,
    warnings: [...cursor.warnings],
    lintIssues: (cursor.lintIssues ?? []).map(issue => ({ ...issue }))
  };
  const baseline = exitConditions(description);
  for (const record of [...records].sort((a, b) => a.version - b.version)) {
    const before = current.status;
    const step = matchStep(before, record, flow, snapshot);
    const effect = snapshot?.ruleEffects[step.id]?.find(effect =>
      effect.flow === flow && effect.position === before);
    const position = snapshot?.catalog.positions.find(position =>
      position.flow === flow && position.position === before);
    const revision = revisionContext(current, flow, record, snapshot);
    const { expectedPositions, responsePositions, revisionInstruction } = revision;
    let pending = current.pendingFailDesign;
    let pendingPositions = current.pendingRevisionPositions;
    const next = foldOntoCursor(current, [record], flow, snapshot);
    let issues = current.lintIssues ?? [];
    if ((record.content_type === "note" && record.payload.ack === true) ||
      (record.content_type === "decision" && record.payload.decision === "close")) {
      issues = [];
    }
    const canonical = record.role.toLowerCase();
    const clear = (issue: LintIssue) => {
      next.warnings = next.warnings.filter(warning => !(warning.code === issue.code && warning.version === issue.last));
      issues = issues.filter(candidate => candidate !== issue);
    };
    const find = (code: LintCode) => issues.find(issue => issue.code === code && issue.role === canonical);
    const warn = (
      code: LintCode,
      message: string,
      location: NonNullable<Warning["location"]>,
      fixes: SupportedFix[],
      requiredRef?: number,
    ) => {
      const previous = find(code);
      const issue: LintIssue = {
        code,
        role: canonical,
        root: previous?.root ?? record.version,
        last: record.version,
        round: (previous?.round ?? 0) + 1,
        ...(requiredRef !== undefined ? { requiredRef } : {})
      };
      if (previous) clear(previous);
      issues.push(issue);
      next.warnings.push({
        version: record.version,
        code,
        message: message + (issue.round >= 2 ? "；修正轮耗尽，请人工处置" : ""),
        location,
        supportedFixes: fixes,
        correction: { root_version: issue.root, round: issue.round, limit: 2, exhausted: issue.round >= 2 }
      });
    };
    const correctionNote = record.content_type === "note" && record.payload.ack !== true;
    const targets = correctionNote
      ? issues.filter(issue =>
        issue.role === canonical && record.role === canonical &&
        (record.payload.ref_version === issue.root ||
          record.payload.ref_version === issue.last))
      : [];
    const noteFix = (field: string, instruction: string, example?: string): SupportedFix => ({
      field,
      instruction,
      ...(example !== undefined ? { example } : {}),
      record: { role: canonical, content_type: "note", ref_version: record.version }
    });
    if (record.role !== canonical &&
      [...(snapshot ? snapshot.roles.map(role => role.id) : WORKER_ROLES), 'human'].includes(canonical)) {
      warn(
        "NON_CANONICAL_ROLE",
        `role 应使用精确小写 ${canonical}，保留原值 ${record.role}`,
        { field: "role" },
        [noteFix("role", "追加同角色小写 note，ref_version 指向本诊断版本；保留原记录。", canonical)]
      );
    } else {
      for (const issue of targets.filter(issue => issue.code === "NON_CANONICAL_ROLE")) clear(issue);
    }

    // An explicit correction note replaces only the addressed diagnostics; it
    // does not replay the source record's verdict or any other transition.
    const reviewCodes = ["REVIEW_EXIT_CONDITIONS_INCOMPLETE", "REVIEW_SCOPE_SECTION_MISSING"] as const;
    for (const code of reviewCodes) {
      if (record.content_type !== "review" && !targets.some(issue => issue.code === code)) continue;
      if (!baseline.items.length) continue;
      const body = record.payload.body ?? "";
      let message: string | undefined;
      let location: NonNullable<Warning["location"]>;
      let fixes: SupportedFix[];
      if (code === "REVIEW_EXIT_CONDITIONS_INCOMPLETE") {
        // The preferred repair for a coverage gap is ALWAYS the field: a JSON
        // string carries the array inside SupportedFix.example's existing
        // string|number shape, and the placeholder evidence means a verbatim
        // copy still cannot clear the lamp.
        const fieldExample = JSON.stringify(baseline.items.map((_, index) => ({
          id: index + 1, verdict: "满足", evidence: "待填写",
        })));
        const fieldFix = noteFix(
          "payload.exit_conditions",
          `追加 note 并引用诊断版本，在 payload.exit_conditions 填写覆盖全部条件的判定数组（id、verdict、evidence）；evidence 用真实核验结果，占位写法不消灯。`,
          fieldExample
        );
        if (Object.hasOwn(record.payload, "exit_conditions")) {
          // Field source: the field, ONLY the field — no body fallback, no
          // merging a partially valid array with body answers. Non-array
          // values (explicit null, scalars, non-array objects, empty arrays)
          // are zero coverage by construction; non-object items and items
          // with a wrong-typed id/verdict/evidence are skipped, duplicate ids
          // add nothing, and invalid extras never erase valid coverage.
          const value: unknown = record.payload.exit_conditions;
          const answered = new Set<number>();
          if (Array.isArray(value)) {
            for (const item of value) {
              if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
              const { id, verdict, evidence } = item as { id?: unknown; verdict?: unknown; evidence?: unknown };
              if (typeof id === "number" && Number.isInteger(id) && id >= 1 &&
                id <= baseline.items.length &&
                typeof verdict === "string" &&
                (EXIT_ITEM_VERDICTS as readonly string[]).includes(verdict) &&
                typeof evidence === "string" &&
                !isPlaceholder(evidence)) {
                answered.add(id);
              }
            }
          }
          if (answered.size < baseline.items.length) {
            message = `退出条件已判定 ${answered.size} / 应判定 ${baseline.items.length}`;
          }
          location = { field: "payload.exit_conditions" };
          fixes = [fieldFix];
        } else {
          // Compatibility body source: the pre-field branch, kept verbatim for
          // records without the field (old records replay identically). The
          // diagnosis keeps the body location, but the FIRST supported fix
          // still points at the field; the body fix stays second as the
          // documented compatible path (body notes keep repairing old reviews).
          const coverage = sections(body, EXIT_REVIEW_HEADING);
          const answered = new Set<number>();
          for (const item of coverage.length === 1 ? listItems(coverage[0]!) : []) {
            const answer = /^(满足|不满足|外部阻塞|已批准延后)\s*[—–:：-]\s*(.+)$/su.exec(item.text);
            if (item.number && item.number <= baseline.items.length && answer &&
              !isPlaceholder(answer[2]!)) {
              answered.add(item.number);
            }
          }
          if (answered.size < baseline.items.length) {
            message = `退出条件已判定 ${answered.size} / 应判定 ${baseline.items.length}`;
          }
          const example = `## ${EXIT_REVIEW_HEADING}\n` + baseline.items
            .map((_, index) => `${index + 1}. <满足|不满足|外部阻塞|已批准延后> — <本项证据或理由>`).join("\n");
          location = { field: "payload.body", section: EXIT_REVIEW_HEADING };
          fixes = [
            fieldFix,
            noteFix(
              "payload.body",
              `追加 note 并引用诊断版本，填写唯一的「## ${EXIT_REVIEW_HEADING}」节；正文用真实核验结果替换占位内容。`,
              example
            )
          ];
        }
      } else {
        const scope = sections(body, SCOPE_REVIEW_HEADING);
        if (scope.length !== 1 || isPlaceholder(scope[0]!.join("\n"), true) ||
          (listItems(scope[0]!).length > 0 &&
            listItems(scope[0]!).every(item => isPlaceholder(item.text, true)))) {
          message = "缺少非空的超出规格的改动节（填写无或改动清单）";
        }
        const example = `## ${SCOPE_REVIEW_HEADING}\n无`;
        location = { field: "payload.body", section: SCOPE_REVIEW_HEADING };
        fixes = [noteFix(
          "payload.body",
          `追加 note 并引用诊断版本，填写唯一的「## ${SCOPE_REVIEW_HEADING}」节；正文用真实核验结果替换占位内容。`,
          example
        )];
      }
      if (message) warn(code, message, location, fixes);
      else { const issue = find(code); if (issue) clear(issue); }
    }
    if (record.content_type === "review") {
      const expectsRevision = snapshot
        ? !!effect?.expected_revision?.length
        : flow === "full" && before === "reviewing" && next.status === "designing";
      const leavesDesignDebt = snapshot
        ? position?.node.kind === "review" && !effect?.expected_revision?.length
        : before === "reviewing" && next.status !== "designing";
      if (expectsRevision && record.payload.verdict === "fail_design" && baseline.items.length) {
        pending = record.version;
        pendingPositions = effect?.expected_revision;
      } else if (pending !== undefined && leavesDesignDebt) {
        pending = undefined;
      }
    }
    const revisionIssue = find("EXPECTED_REVISION");
    const expected = pending ?? revisionIssue?.requiredRef;
    const revisionDelivery = snapshot
      ? effect?.delivery === 'revision' && responsePositions.includes(before)
      : (before === "revising" || before === "implementing") && next.status === "reviewing";
    const validRevision = record.content_type === "revision" && revisionDelivery &&
      record.payload.ref_version === expected;
    if (validRevision) {
      if (revisionIssue) clear(revisionIssue);
      if (record.payload.ref_version === pending) pending = undefined;
    } else if (((snapshot ? expectedPositions.includes(before) : before === "implementing") &&
      record.content_type === "code_changes" &&
      pending !== undefined) ||
      (revisionIssue && pending === revisionIssue.requiredRef &&
        record.content_type === "revision" &&
        (snapshot ? !snapshot.states[flow]![before]!.absorbing : before !== "closed"))) {
      const required = expected!;
      const target = { role: canonical, content_type: "revision", ref_version: required };
      warn(
        "EXPECTED_REVISION",
        `应为 revision，并引用 fail_design review v${required}`,
        { field: "content_type" },
        [
          {
            field: "content_type",
            example: "revision",
            record: target,
            instruction: revisionInstruction
          },
          {
            field: "payload.ref_version",
            example: required,
            record: target,
            instruction: "引用打回设计的 fail_design review 版本。"
          },
        ],
        required
      );
    }
    const delivered = snapshot
      ? effect?.counts_round === true
      : before !== next.status &&
      (record.content_type === "code_changes" || record.content_type === "revision" ||
        (flow === "design" && record.content_type === "design")) &&
      (next.status === "reviewing" || next.status === "pending_approval");
    const launch = record.content_type === "note" ? record.payload.launch : undefined;
    const matchingLaunch = typeof launch === "object" && launch !== null &&
      "role" in launch &&
      typeof launch.role === "string" &&
      (snapshot
        ? snapshot.states[flow]![next.status]!.waiting_for
        : WAITING_FOR_BASE[next.status]) === `agent:${launch.role}`;
    // A progress/ack note must not move the run window. A status flip clears
    // the prior role's marker, including a previous turn of the same role.
    const roundStart = before !== next.status || matchingLaunch
      ? record.timestamp
      : current.current_round_started_at;
    current = {
      status: next.status,
      prevVersion: next.prevVersion,
      warnings: next.warnings,
      ...(next.reviewGateWarnings?.length
        ? { reviewGateWarnings: next.reviewGateWarnings }
        : {}),
      lintIssues: issues,
      pending_since: pendingSince(current, next, record, flow, snapshot),
      round_count: (current.round_count ?? 0) + (delivered ? 1 : 0),
      ...(roundStart !== undefined ? { current_round_started_at: roundStart } : {}),
      ...pendingRevision(pending, pendingPositions),
    };
  }
  const needs_attention = current.warnings.length > 0;
  return {
    ...current,
    needs_attention,
    waiting_for: snapshotWaiting(current.status, needs_attention, flow, snapshot)
  };
}
