import { WORKER_ROLES, SKILL_ORDER, formRole } from '../../hub/role-catalog.js';
import type { RecordCatalog } from "../../protocol/record-catalog.js";
import { RECORD_CATALOG } from "../../hub/intent-catalog-data.js";
import { describeProtocol, describeIntentProtocol } from "../../hub/catalog-protocol.js";
import { REVIEW_VERDICTS } from "../../protocol/record-vocabulary.js";
import { DEFAULT_HUB_URL, DEFAULT_EVENT_PORT } from "./shared.js";

export function usageFor(catalog: RecordCatalog = RECORD_CATALOG, readViews = true): string {
return `tut — Take Ur Turn Context Hub

Usage:
  tut agent add <id> --from <file|->
      Import a minimal JSON invocation declaration (stdin: --from -), with
      static field diagnostics; saves config without TTY, samples or probe.
      Then: tut assign ${formRole('implementation-initial').id} binding:<id>; tut start-next <task-id>.
      binding: is reserved for explicit config.agent_bindings references;
      missing or invalid bindings fail without executable/profile fallback.
      Legacy: --prompt stdin|argv:<index> -- <executable> [args...].
  tut agent setup <id> [--from <file|->]
      Optional declaration import/enhancement helper. No arguments prints
      bundled authoring guidance; --from imports a binding or native profile.
      Session/resume/usage declarations are optional. Saving runs no model.
  tut agent probe <id>
      Run fresh/session/resume/usage native CLI smoke checks using the owning
      workspace profiles (.context-hub/agents/*.json). Executes the configured
      CLI/model in an isolated temporary rig; preserves evidence and reports
      unsupported usage explicitly. Exit 0 = declared contracts checked.
  tut run [--task <id>] [--fix-preflight] -- <command...>
      Start a detached POSIX process group in the calling cwd; prints run-id.
      Offline log/meta: <hub-root>/.context-hub/runs/<run-id>/ (TUT_HUB_ROOT or nearest Hub root).
      preflight: when the cwd is a Node checkout declaring dependencies
      (or a TUT source checkout), missing node_modules/dist refuses the run
      with repair guidance; --fix-preflight runs the SUPPORTED repairs
      (npm ci under a lockfile, npm run build for TUT dist) in-checkout,
      bounded and visible on stderr, before re-checking. A FAILED repair
      step always refuses, even when half-applied artifacts exist. Non-JS/
      no-manifest directories are never gated.
  tut ps [--json]
      Read run snapshots and actual PID/group liveness; stale/incomplete runs stay visible.
  tut attach <run-id>
      Replay the last 50 lines and follow append-only log; Ctrl-C exits only this view.
  tut stop <run-id>
      Request root SIGINT (5s), then original-group TERM (5s), KILL and verify (2s).
      Original supervisor owns signals; shows cooperative/forced outcome and group-only scope.
      Legacy active runs are unsupported; optional project Hub audit is best-effort.
  tut repair-run <run-id>
      Disposition an unreadable run archive (tut ps: incomplete/unreadable).
      Protocol repair first: a complete meta.<hex>.tmp left by an interrupted
      atomic write is adopted as meta.json (invalid previous bytes preserved).
      Otherwise the invalid meta.json is isolated as meta.json.broken[.<hex>]
      — bytes preserved for forensics, tut ps shows a quarantined marker.
      Refused while the process group is alive/unprobeable or the identity is
      unparseable. The run log is NEVER touched or deleted (evidence material).
  tut resume <run-id> [instruction] [--fix-preflight]
      Continue a COMPLETED run's exact native session in a NEW run (new
      run-id/log/PID/PGID/attempt; the old evidence stays untouched).
      codex/opencode resume via the observed agent_session_id; opencode uses
      --session and requires explicit --auto. pi resumes only a
      session identity that is stored AND verified in this project's session
      store (a missing pi session is refused — pi would silently create one).
      The instruction is one string (default: a continuation prompt, or the
      role doorbell for managed runs); quote it, or put it after -- when it
      starts with a hyphen. An explicit instruction is never approval/ack/
      scope-widening evidence. Managed (headless-owned) resumes additionally
      require the same-root Hub online, the task still waiting for the same
      role (verified in BOTH /state and the task log, inside the admission
      critical section), no needs_attention, not pending_approval/approved/
      closed, and append a manual launch marker before spawn. Cross-process admission:
      an incomplete run or pending intent holding the session (or the task,
      for managed runs) refuses the spawn. stdout: the new run-id only; exit 0
      = startup confirmed, not task success. A best-effort project-scope
      operation note records the resume (audit, not authorization).
  tut live-view --layout <json-file>
      Read-only terminal seat grid. The layout declares schema:1, rows,
      columns, and seats [{id,row,column,label?,selector}] where selector is
      {task_id,role} (explicit headless ownership only) or {run_id} (fixed).
      Every pane is THIS package's tut attach child (stdin ignored — no
      typing channel, no stop/resume/decide). A task+role seat shows the
      single incomplete run, a conflict when several, or the latest complete
      one; new runs take over the seat in place. Ctrl-C closes the view and
      its attach children only; the observed runs keep running for any other
      attach. Requires a TTY (use tut attach <run-id> otherwise).
  tut mcp
      Bridge MCP stdio to this workspace's verified local Hub.
      Uses TUT_HUB_URL, TUT_HUB_ROOT/cwd and bounded discovery; stdout is MCP only.
      Exit: 0 EOF, 1 usage/internal, 2 initial connection, 3 reconnect exhausted.
  tut serve [--port <n>] [--root <dir>]
      Start the Context Hub (MCP + /state). Default ${DEFAULT_HUB_URL}; port 0 = ephemeral.
  tut notify [--url <u>] [--interval <s>] [--event-port <p>] [--stall-timeout <m>] [--working-timeout <s>]
      Run the Notifier (poll /state, receive agent events, notify via channels).
      Defaults: url ${DEFAULT_HUB_URL}, interval 5s, event-port ${DEFAULT_EVENT_PORT},
      stall-timeout 30min, launch-working timeout 300s. --interval is clamped
      to a 1s floor (polling faster self-excites against the hub).
  tut mode <manual|auto> [--url <u>]
      Switch flow_mode (takes effect on the next poll cycle).
  tut config get <key> [--root <dir>]
  tut config set <key> <value> [--root <dir>]
      launch_mode: tui (default) | detached; selects start-next / Notifier launches.
      headless is a compatibility alias; get/set use detached.
      Read / write project runtime config (.context-hub/config.json — the
      file serve re-reads every request for runtime settings; works with
      the Hub down, same discipline as
      tut assign). Keys: flow_mode ("manual"|"auto" — the offline equivalent
      of tut mode), usage_audit (off | on; when on, tut up starts the shipped usage watcher), auto.remediate (off | enter-repress), auto.launch_roles (comma-separated bare role names —
      e.g. ${WORKER_ROLES.join(',')}; "" clears the whitelist), review_standards
      (comma-separated non-empty file paths, e.g. standards/review.md,/shared/team.txt;
      missing or "" = disabled; item edges trimmed; no ASCII control characters
      or empty items; filenames containing commas unsupported). The reviewing agent
      loads configured files only at the first full review of a task; Hub does
      not load their contents.
      Relative paths resolve from the reviewed checkout's project root (the
      worktree root for worktree tasks); absolute paths are literal local paths,
      with no shell/glob/variable/tilde expansion. get also
      reads notify (read-only: an object config,
      edit config.json by hand). Unknown keys and illegal values are
      rejected with the available keys and their value domains. Default
      --root: .context-hub (relative to cwd — run from the project root,
      the same root tut serve defaults to). For review_standards, select the owning
      Hub's actual storage directory with --root, even from a worktree;
      TUT_HUB_ROOT is not automatically used by config.
  tut start-next [<task_id>] [--url <u>] [--force] [--fresh]
      Human-confirmed launch of the next agent. Without task_id: pick the single
      task waiting on an agent (none → list human-waiting tasks; ambiguous →
      list candidates and ask to specify). Duplicate launches are blocked;
      --force permits a manual retry only in tui mode, after inspecting the
      agent session/logs and outstanding calls. Detached mode rejects --force;
      use tut resume <run-id> for the original run or report to a human for a decision.
      --fresh (orthogonal to --force) requests a new
      same-role session for an outside perspective; the Notifier never passes it.
      In tui mode, --fresh closes the task's same-role pane and creates a new one.
  tut launch [--fresh] <task_id> <role> [<agent> [<arg>...]]
  tut launch --cleanup <task_id>
      Internal launch entry used by start-next, Notifier, and the POSIX shim.
      Task routing applies to this legacy positional door too: the task's
      frozen checkout (and cast) are read from /state at planning, so a
      worktree task born here still lands on its checkout root.
  tut watch [<task_id>] [--url <u>] [--interval <s>]
      Watch a task until its derived state changes, then exit with a code
      for the situation: 0 = round boundary (a new record advanced the
      state — someone's turn, including the pending_approval human gate),
      2 = terminal state (approved / closed), 3 = needs attention,
      1 = operational error (unreachable Hub, unknown task, ambiguous
      selection). Baseline is the state at start; a task ALREADY terminal
      or needs-attention exits immediately. Without task_id: the single
      task waiting for an agent (same default selection as start-next).
      Default interval 5s; transient fetch failures are retried with a
      throttled warning.
  tut create --title <t> --description <d> --creator <c> --role <r> [--flow <full|direct|solo|design>] [--cast <role=command>]... [--checkout <current|worktree:path>] [--checkout-path <p>] [--checkout-ref <ref>] [--url <u>]
      Create a task; prints task_id, status, version. flow picks the workflow
      (immutable after creation, default full): full = design → implement →
      review → approval; direct = design already exists, starts implementing;
      design = plan only: design → review → human adoption, no ${formRole('implementation-initial').id};
      solo = small change, starts implementing, no design round (design =
      reference note), review skipped (code_changes → approval directly).
      cast routes individual roles of THIS task to other agents (e.g.
      --cast ${formRole('implementation-initial').id}=${formRole('implementation-initial').default_route} --cast '${formRole('assessment').id}=${formRole('assessment').default_route} --model gpt-5.6'); routing
      only, immutable like flow. The legacy comma form remains supported;
      command values are shell-neutral argv words.
      checkout optionally freezes this task's execution directory: use
      --checkout current (default) or --checkout worktree:<path> (equivalent
      to --checkout worktree --checkout-path <path>). The path must name a
      worktree prepared by the caller; TUT does not run git worktree create.
      A worktree checkout must carry the path: --checkout-ref is accepted
      only as an annotation next to a path, never instead of one — the
      launcher resolves the path and never creates worktrees, so a ref-only
      task could never start. Create warns (non-blocking) when the path does
      not exist yet.
      create is the initiating-side action (host/human): the task exists before
      any delivery, and the first round is an ordinary round — manual mode
      starts it with tut start-next <task_id>; auto mode lets the Notifier
      auto-launch it (per its whitelist).
  tut publish <task_id> --role <r> --content-type <t> --summary <s>
             (--body <text> | --payload-file <md>)
             [--verdict <${REVIEW_VERDICTS.join("|")}>] [--commits <a,b>]
             [--exit-conditions-file <json>] [--ref-version <n>] [--expected-version <n>] [--agent <a>] [--model <m>] [--url <u>]
      Append a context record. --summary required; body via --body or --payload-file.
      --exit-conditions-file parses its JSON file into payload.exit_conditions.
      Unreadable file or JSON syntax error
      fails before any request; a legal-JSON wrong shape is submitted verbatim
      and diagnosed by the record lint.
      Shared payload field and outcome definitions:
${describeProtocol(catalog).text.split("\n").map(line => `      ${line}`).join("\n")}
  tut publish <task_id> --role <r> --intent <id> --summary <s>
             (--body <text> | --payload-file <md>) --expected-version <n> --catalog-version <hash>
             [--outcome <value>] [--targets <id,...>] [--primary-target <id>]
             [--code-changed <true|false>] [--no-code-reason <text>] [--commits <a,b>]
             [--fields-file <json>] [--exit-conditions-file <json>] [--agent <a>] [--model <m>] [--url <u>]
      Mutually exclusive with --content-type, --verdict and --ref-version.
      --fields-file supplies additional author fields; duplicate keys are errors.
      Construction errors include code, location and current candidates; no automatic retry or fallback.
${describeIntentProtocol(catalog).text.split("\n").map(line => `      ${line}`).join("\n")}
  tut read <task_id> [--since-version <n>] [--json] [--url <u>]
      Read a task's records + derived status and a short guide for each role. --since-version returns records
      with version >= n (n itself included). --json for machine output.
${readViews ? `  tut read <task_id> --view turn --position <node> [--json] [--url <u>]
  tut read project --view turn [--json] [--url <u>]
  tut read <task_id|project> --versions <n,n,...> [--json] [--url <u>]
      Read turn materials at a frozen workflow position, a project index, or exact original records.
      View flags are mutually exclusive with --since-version. Text views show the full description, index and selected bodies.
` : ""}  tut list [--status <s>] [--json] [--url <u>]
      List tasks (optionally filtered by derived status).
  tut decide <task_id> --decision <approve|reject|close> --by <b> [--reason <text>] [--url <u>]
      Record a human decision. decide close also cleans up task execution resources
      (best-effort; the decision itself never depends on resource cleanup).
      The Herdr launcher reaps the task's round panes.
  tut workflow freeze-existing [--url <u>]
      Explicitly freeze pre-snapshot tasks using the fixed legacy baseline.
  tut workflow relocate-snapshots --to refs|inline [--task <id>] [--dry-run] [--url <u>]
      Convert frozen snapshot carriers through the running Hub; records and
      task versions stay unchanged. Repeated runs skip converted tasks.
      Partial failures return nonzero and retain successful conversions.
      Before installing an old reader, convert all tasks to inline and verify.
  tut prune <task_id> --by <name> --reason <text> [--archive <dir>] [--url <u>]
      Human-authorized disposal of one closed task through the running Hub.
      Appends and syncs .context-hub/tasks/.pruned.jsonl before removing the
      task directory. Non-closed/missing tasks fail. --by names the human
      authorizing disposal; naming them does not itself grant permission.
      Default: no copy. --archive copies the complete directory to
      <dir>/<task_id> first; dir must be outside Hub storage and the copy
      must not already exist. Relative paths resolve from the caller's cwd.
      Run archives remain, including orphan references; pruned IDs stay reserved.
      Manifest entries record intent: a failed removal can leave the task
      present. Inspect after errors before retrying; no batch pruning.
  tut assign <role> <command...>
      Change which agent command occupies a role seat, writing the owning rig's
      .context-hub/config.json (TUT_HUB_ROOT or nearest rig). First assign captures the effective legacy
      lineup; config.roles is then authoritative (no per-role fallback).
      Unknown keys survive; corrupt config or conflicting legacy keys refuse.
      workspace.json stays readable when config.roles is absent, and is never written.
  tut up [--url <u>] [--event-port <p>] [--root <dir>] [--adopt] [--dry-run]
      Provision workspace services (idempotent): hub + notifier. Agent execution
      resources are provisioned on demand at hand-off time. --url targets a
      non-default local hub (loopback + explicit port; it must not equal the
      event port — up refuses the collision up front). --event-port moves the
      notifier's event listener off ${DEFAULT_EVENT_PORT}: up probes, provisions,
      and renders the notify command against the same port (a non-default port
      is passed through explicitly so the provisioned notifier cannot drift
      back to the default). --root names the rig root explicitly (the directory
      owning .context-hub; default: cwd's rig root — same locator as tut down).
      The config key power.mode selects the power implementation: "herdr"
      (default — provisions hub + notify panes; agent panes are created on demand) or
      "standalone" — up itself raises detached process groups (hub + notifier,
      plus the opt-in usage watcher), records their pid/pgid/port facts in
      .context-hub/runtime/power.json, and tut down stops them. Illegal power.mode
      values (or an unreadable config) fail visibly before any provisioning.
      Standalone up and doctor report unregistered live services as power drift.
      --adopt explicitly registers verified same-root listeners for tut down;
      requires a unique listener PID and start token (plus an independent
      process group on POSIX). Windows uses PowerShell creation-time and TCP
      ownership queries; records pgid=null and process_scope=windows-tree.
      Adopted services record adopted=true, session_inherited=false: an existing
      process cannot inherit a new TUT_POWER_SESSION, so leaderless descendants
      remain unattributable. Without --adopt, reuse grants no new signal rights.
      --adopt --dry-run verifies and previews adoption without writing state.
  tut down [--root <dir>]
      Stop this rig's standalone services (power.mode=standalone): read
      .context-hub/runtime/power.json and stop in reverse start order (notifier →
      usage watcher → hub) — on POSIX, SIGTERM to each recorded process group, grace
      window, liveness re-check, SIGKILL escalation, final port re-check.
      Signals are identity-gated (a live pid is not ownership: recycled or
      unverifiable pids are never signaled) and group-scoped (a leader that
      exits first never masks stubborn members; completion requires the
      whole group gone). A leftover group whose recorded leader is gone is
      cleaned up only when a live member verifies against this rig's power
      member registry (a session marker bound to the SURVIVING service
      instance — repeated ups reuse services and keep their sessions —
      inherited by the services' launch children); otherwise it is refused
      visibly. A failed down never records a stop — repeated downs re-verify
      instead of trusting the marker. Idempotent once fully stopped. Runs are
      NEVER terminated by down — each run is an independent detached process
      group and survives the rig; down lists the surviving runs before
      stopping services. In herdr mode (power.mode=herdr, the default) down
      refuses with the herdr shutdown pointer (stop the tut-sys panes) —
      never a silent no-op.
      Windows stops a creation-token-verified process tree via native handles,
      excluding recorded run roots/supervisors and in-flight run supervisors.
      It force-terminates services; no POSIX signal/grace or Job Object container
      is claimed. An absent leader before capture, unreadable identity, or
      unreadable run metadata refuses cleanup. Already orphaned descendants
      and descendants escaping between snapshots are a documented gap.
  tut ack <task_id> [--note <text>] [--url <u>]
      Acknowledge a task's anomalies as handled: appends a human note with
      ack=true — accumulated warnings clear and needs_attention resets on
      the next state pass. Existing records are never modified.
  tut status [--json] [--url <u>]
      Human overview: task totals (attention/closed counts) plus a table of
      every task — needs_attention first, then newest updates first.
      One-shot snapshot (continuous watching is tut notify's job); --json
      prints the same filtered/sorted snapshot for scripts.
  tut doctor [--root <dir>] [--url <u>] [--checkout <dir>] [--fix-preflight] [--json]
      Report-only environment & assembly self-check: nine checks — hub
      reachability (/state), notifier event port, config & workspace chain,
      agent executables, storage health, path safety & probe endpoints,
      platform info, agent-channel network verdicts, checkout preflight.
      Linked worktree HEAD/ref warnings are advisory, including without a
      Node manifest. Git switch guidance is manual only; no Git repair is
      automated, even with --fix-preflight. Main/non-worktree directories
      are not applicable to this check. Matching task refs from a verified
      Hub are checked when available; offline checks cannot infer task refs.
      Checks never modify anything; every problem comes with a fix command to
      run by hand. --checkout names the directory the preflight check
      inspects (default: cwd — the run/resume execution target; --root stays
      the STORAGE directory and keeps its meaning). --fix-preflight repairs
      ONLY the preflight items (npm ci under a supported lockfile, npm run
      build for a TUT source checkout's dist), bounded and visible, then
      re-checks; a source checkout missing dist bootstraps via the INSTALLED
      tut: tut doctor --checkout <source-path> --fix-preflight. Exit 0 = no
      failing check (warnings allowed), 1 = at least one failing check;
      --json prints the machine-readable DoctorReport (the same
      report the text rendering draws from). Defaults: --root .context-hub
      (relative to cwd), --url the default hub.
  tut stats [task_id ...] [--root <dir>] [--json]
      Offline, read-only statistics from local records and usage sidecars via
      Store. Default batch = all tasks; task IDs select a batch. Project scope
      is excluded. --root names the .context-hub directory (default under
      TUT_HUB_ROOT or cwd). No sweeping, writes, launches, or Hub required.
      Reports strict review pass rate, first-review pass rate, revisions,
      current waiting blockers, per-role deliveries, and tokens BY AGENT.
      Missing/incomplete/invalid usage and degraded tasks are explicit; no
      reviews = null/n/a. Pi and Codex token totals use different native
      accounting. --json includes metric definitions and coverage.
  tut repair-meta <task_id> [--title <t>] [--description <d>] [--creator <c>] [--created-at <iso>]
                  [--flow <full|direct|solo|design>] [--cast <role=command>]... [--checkout <current|worktree:path>] [--url <u>]
                  [--from-snapshot <file>]
      meta-rebuild storage repair: rebuild a corrupt/missing
      meta.json through the RUNNING hub (POST /repair-meta, its single-writer
      queue — same discipline as tut mode; a second process writing meta
      directly would race concurrent appends). version is computed
      server-side from the record files, never caller input. Rebuild fields
      are your best available archive (notifier snapshot, read response,
      notes); omit what is unknown — title falls back to the task_id, flow to
      full. A readable meta is refused (repair is not an overwrite path),
      records are never touched, and the repair itself does not close the
      task — decide close afterwards if that was the intent.
      --from-snapshot reads a previously saved Notifier /state JSON response
      and prefills title/flow/cast for this task. Explicit flags override
      snapshot fields (cast overrides per role). An unavailable/invalid or
      unmatched snapshot warns and keeps manual fields/defaults. The Notifier
      currently keeps its snapshot in memory; this flag requires a retained
      file, not a live /state fetch after corruption. Check its provenance
      and age before repair; snapshots do not supply description or checkout.
  tut recover-record <task_id> <record_file> --from <path> [--source <text>] [--url <u>]
      record-recovery registration: register the
      recovered ORIGINAL bytes of a corrupt record file. Fetch them from an
      external snapshot yourself (backup / shared repo / team git — the hub
      never fetches backups); --from points at that copy, --source is the
      provenance note for the audit trail. The corrupt original stays on
      disk byte-for-byte (pinned evidence); the recovered copy lands as
      <record_file>.recovered and the fold substitutes it deterministically.
      Diagnosis of which file is corrupt: tut doctor (report-only).
  tut skill <${SKILL_ORDER.join('|')}>
      Print a role skill's full text. The skills directory is resolved
      module-relative (../skills — npm install, git clone, and npm link
      shapes all work), read locally, zero network: runs inside
      default-sandboxed agent sessions.
  tut init
      Full onboarding for this repo, one command, idempotent (a non-JS
      repo becomes a TUT project without any hand editing): creates
      .context-hub/, appends it to .gitignore (no duplicate entry when the
      ignore rule is already there), and maintains the TUT block in this
      project's AGENTS.md (creates the file when absent; an existing marked
      block is refreshed in place, never duplicated). The block tells
      agents receiving "act as TUT Host / drive this task" instructions to
      run 'tut skill host'; worker-role skills are supplied automatically
      by the launcher.

--url selects a Hub belonging to this workspace (verified via /state.hub_root).
Without --url, try TUT_HUB_URL or ${DEFAULT_HUB_URL}, then discover this
workspace's hub on local ports 3001–3199. Run tut up to start a missing rig;
up automatically selects a free hub/notifier pair. An explicit foreign
--url is rejected; use the matching workspace or correct the URL.
`;
}

export const USAGE = usageFor();

const HUMAN_COMMANDS = ['up', 'down', 'status', 'decide', 'doctor'];
const WORKER_COMMANDS = ['publish', 'read', 'list', 'watch', 'skill'];

/** The first-class help command is separate from the frozen legacy diagnostics. */
export function helpFor(all = false): string {
  const overview = `tut — Take Ur Turn Context Hub

Human commands:
  tut up [options]                     Start workspace services.
  tut down [--root <dir>]              Stop workspace services.
  tut status [options]                 Inspect tasks and runs.
  tut decide <task_id> [options]       Record a human decision.
  tut doctor [options]                 Check workspace health.
`;
  if (!all) return `${overview}\nRun 'tut help --all' for every command, option and permanent alias.\n`;

  // Reuse the authoritative full syntax and descriptions without changing
  // legacy usage bytes. Each top-level synopsis starts a reference block.
  const footerAt = USAGE.indexOf('\n--url selects');
  const blocks = USAGE.slice(0, footerAt).split(/(?=^  tut )/m).slice(1);
  const groups = [
    { title: 'Human (人的手)', commands: HUMAN_COMMANDS, note: 'Use the Kibitz /board page for human reading and review.' },
    { title: 'Host (Host 的手)', commands: ['create', 'start-next', 'resume', 'stop', 'run', 'config', 'assign', 'launch', 'mode'], note: 'The Host asks before each task creation, drives launches, and diagnoses resumes.\nlaunch is a permanent start-next alias; explicit role/agent and internal forms remain supported.\nmode is the permanent online alias of config set flow_mode; its --url and JSON output remain supported.\nFor config set flow_mode, select the owning Hub storage directory explicitly with --root.' },
    { title: 'Worker (worker 的手)', commands: [...WORKER_COMMANDS, 'mcp'], note: 'The worker namespace is the primary record API. Bare publish/read/list/watch/skill paths are permanent aliases.\nlist and worker list are also available as status --tasks.' },
    { title: 'Maintenance, observation and setup (维修·观察·一次性)', commands: ['help', 'version', 'repair-run', 'repair-meta', 'recover-record', 'agent', 'attach', 'stats', 'ps', 'ack', 'workflow', 'prune', 'serve', 'notify', 'init'], note: 'Permanent aliases: repair-run -> repair run; repair-meta -> repair meta; recover-record -> repair record.\nps is the permanent status --runs alias.\nlive-view is deprecated; use the Kibitz /board page. The legacy entry remains available for compatibility.' },
  ];
  const extra: Record<string, string> = {
    help: `
  tut help [--all]
      Show the five human commands; --all includes all four command groups.
`,
    version: `
  tut --version
  tut -v
      Print the installed package version without contacting a Hub.
`,
    status: `
  tut status --tasks [--status <s>] [--json] [--url <u>]
      Task listing, including project scope; same output and flags as list.
  tut status --runs [--json]
      Offline run snapshots; same output and flags as ps.
      --tasks and --runs are mutually exclusive.
`,
    create: `
  tut create --title <t> --description <d> --creator <c> --role <r> --flow <flow_id> --workflow-file <path> [options]
      Load a custom workflow declaration; --flow is required and selects a flow in that file.
`,
    config: `
  tut config set flow_mode <manual|auto> --root <hub-storage-dir>
      Set the owning Hub's flow mode using its actual storage directory (the serve --root directory).
      Default storage layout only (Hub storage is <project-root>/.context-hub):
      from the Hub project root, use --root .context-hub; from a task worktree or subdirectory
      with TUT_HUB_ROOT bound to that Hub (POSIX shell), use:
        tut config set flow_mode auto --root "$TUT_HUB_ROOT/.context-hub"
      Custom storage layout, even with TUT_HUB_ROOT set: pass the actual serve --root
      storage directory as an absolute path, replacing the example path below:
        tut config set flow_mode auto --root "/absolute/path/to/hub-storage"
      TUT_HUB_ROOT alone does not establish the default storage layout. If it is unset,
      also pass the actual storage directory as an absolute path.
      config defaults to the calling directory's .context-hub; it does not infer --root
      from TUT_HUB_ROOT or TUT_HUB_URL. A bare call can edit another config.
`,
    skill: `
  tut skill <role> --task <task_id> [--url <u>]
  tut worker skill <role> --task <task_id> [--url <u>]
      Print the role skill from the task's frozen workflow, including custom roles.
`,
  };
  const repairs: Record<string, string> = { 'repair-run': 'repair run', 'repair-meta': 'repair meta', 'recover-record': 'repair record' };
  return 'tut — Take Ur Turn Context Hub\n' + groups.map(group => {
    const selected = group.commands.map(command => {
      const name = repairs[command] ?? (WORKER_COMMANDS.includes(command) ? `worker ${command}` : command);
      return blocks.filter(block => block.startsWith(`  tut ${command}\n`) || block.startsWith(`  tut ${command} `))
        .join('').replace(new RegExp(`^  tut ${command}(?= |$)`, 'gm'), `  tut ${name}`) + (extra[command] ?? '');
    });
    return `\n${group.title}:\n${selected.join('')}\n${group.note}\n`;
  }).join('') + USAGE.slice(footerAt);
}
