# TUT — Take Ur Turn

[English](./README.md) | [简体中文](./README.zh-CN.md)

## What is TUT

TUT coordinates coding agents that use different models and CLIs, so you can hand work between designers, implementers and reviewers without carrying the conversation between them yourself. Describe what you want in a **Host** conversation, follow the agents’ work, then accept it or ask for changes. The **Context Hub** keeps the shared task history, the **Notifier** alerts you when attention is needed, and the **Kibitz board** shows progress and deliveries. Run agents in Herdr terminal panes or as detached processes on your machine.

```text
You ◄──── request / progress ────► Host conversation
                                        ↕
                                  Worker agents
                             design → build → review
                                        ↕
                            You at the approval gate
                            accept / request changes
```

## Install & power

You need Node.js ≥ 20 and an installed, authenticated coding-agent CLI. Install the package, which includes the built CLI, skills and launchers:

```bash
npm install -g take-ur-turn
tut --version
```

Expect the installed package version. Run the remaining commands from the project you want agents to work on:

```bash
tut init
```

This prepares the project's local TUT setup; repeating it is safe. Choose one service path below.

### Standalone: without Herdr

```bash
tut config set power.mode standalone --root .context-hub
tut config set launch_mode detached --root .context-hub
tut up
tut status
```

Expect Hub and Notifier services to start and a task overview, initially empty in a new project. Repeating `up` reuses the running services. Use `tut down` to stop the services and `tut stop RUN_ID` to stop an agent run.

### Herdr: terminal panes

Install [Herdr](https://github.com/herdrdev/herdr) separately and run these commands inside a Herdr pane:

```bash
tut config set power.mode herdr --root .context-hub
tut config set launch_mode tui --root .context-hub
tut up
tut status
```

Expect Hub and Notifier system panes; worker panes appear when a task round starts. In this mode `tut down` reports the Herdr shutdown instructions: stop the `tut-sys` panes.

For pane status events, create `~/.config/herdr/plugins/tut-notify/herdr-plugin.toml` with the following content. Replace both command paths with absolute paths to Node and the installed package (`node -p "process.execPath"` and `npm root -g` help locate them):

```toml
id = "tut.notify"
name = "TUT agent events"
version = "0.2.0"
min_herdr_version = "0.7.0"
description = "Forward agent status changes to TUT herdr-hook.mjs"
platforms = ["macos", "linux", "windows"]

[[events]]
on = "pane.agent_status_changed"
command = ["/absolute/path/to/node", "/absolute/path/to/take-ur-turn/scripts/herdr-hook.mjs"]
```

Paths are literal: no tilde or shell expansion; Windows TOML paths need forward slashes or escaped backslashes. Link the plugin and confirm it is enabled:

```bash
herdr plugin link ~/.config/herdr/plugins/tut-notify
herdr plugin list
```

With Hub and Notifier running, start a pane agent and check the Notifier log for events. If you use `tut up --event-port PORT`, set matching `TUT_EVENT_PORT_URL=http://127.0.0.1:PORT/agent-event` in the plugin and launcher's inherited environment; the default event port is 3002.

## Onboard your agent

Choose which jobs your installed, authenticated CLI will do. For Codex:

```bash
tut assign architect codex --sandbox workspace-write
tut assign executor codex --sandbox workspace-write
tut assign reviewer codex --sandbox workspace-write
```

Expect the assignments to be saved in `.context-hub/config.json`. Use these assignments for the first task below.

**Optional: your own CLI.** To connect a custom CLI, use its local `--help` and `tut agent setup` to prepare `declaration.json` with its executable and input format. Import and assign it with:

```bash
tut agent add worker-x --from declaration.json
tut assign executor binding:worker-x
```

Expect the declaration to pass validation and the assignment to be saved; subsequent implementation rounds will use this CLI. Use argv or stdin for its input format; `--from -` reads the declaration from stdin.

For Codex MCP, run the following from the project root in a POSIX shell:

```bash
codex mcp add tut --env "TUT_HUB_ROOT=$PWD" -- tut mcp
codex mcp get tut
```

Expect a stdio server with command `tut`, arguments `["mcp"]` and `TUT_HUB_ROOT` set to this project's absolute path. Keep the Hub running after `tut up`, restart Codex and use `/mcp` to inspect the server and its `context.*` tools. Other clients need the same command, arguments and environment in their own configuration format. The [Codex MCP setup guide](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) also documents TOML configuration.

Set `TUT_HUB_ROOT` to the project directory and let TUT discover its running Hub. When switching projects, update or remove the global setting.

If MCP is unavailable, workers can use the CLI channel from the same project:

```bash
tut worker list
tut worker skill executor
```

Expect task listings and the instructions for an implementation agent. Once a task exists, `tut worker read TASK_ID --view turn --position implementing` reads its working context; `tut worker publish` records its delivery. `tut help --all` lists the complete arguments.

## First task

Choose the task’s flow when you create it:

| Flow | Use it for | Path |
|---|---|---|
| `full` (default) | Work that needs a design and implementation | Design → implementation → review → human approval |
| `direct` | Implementation with an existing design | Implementation → review → human approval |
| `solo` | A small change that can skip review | Implementation → human approval |
| `design` | A plan you want reviewed before building | Design → review → human adoption; no implementation round |

For a first small task, in the default manual mode:

```bash
tut create --title "Clarify the application welcome text" \
  --description "Improve the application's welcome text. Acceptance: explain the change and run the application's existing checks." \
  --creator your-name --role human --flow solo
```

Expect a `task_id`, `implementing` status and version 0. Replace `TASK_ID` below with that ID and `your-name` with your name:

```bash
tut start-next TASK_ID
tut status
```

Expect your implementation agent to start in a terminal pane or detached process, using the execution mode you chose during setup. For flows with more rounds, run `tut start-next TASK_ID` each time the task waits for an agent. In auto mode, the Notifier starts the roles you enabled and pauses for your approval. A review can return work for changes. To build an accepted design, create a separate direct task and reference the design task in its description.

When the task reaches `pending_approval`, read the delivery on `/board` at the Hub address reported by `up`, then record your decision:

```bash
tut decide TASK_ID --decision approve --by your-name
```

Expect the task to close. Use `--decision reject --reason "what must change"` to return work, or `--decision close --reason "why work is ending"` to end a task at any point. Create another task for follow-up changes after approval.

## Host mode

After `tut init`, open an interactive agent conversation in your project and say `Act as TUT Host and drive this task end to end: <request>` to have it load `tut skill host`. Describe the outcome you want; the Host checks the environment, helps define acceptance and asks you before creating each task. It starts the agents, follows their progress and brings results back to you. Worker agents produce and record the designs, implementations, reviews and revisions. At an approval gate, inspect the delivery and tell the Host whether to accept it, request changes or end the task. In auto mode, the next enabled agent starts automatically while the Host focuses on decisions and problems that need your attention.

## Day-to-day commands & config

`tut help` shows the five human commands; `tut help --all` adds Host, Worker and Maintenance groups and their full options.

| I want to… | Command |
|---|---|
| Start / stop services | `tut up` / `tut down` |
| See tasks / read deliveries | `tut status` / open the Hub's `/board` |
| Accept, return or end work | `tut decide TASK_ID --decision approve\|reject\|close --by your-name` |
| Inspect runs / follow a log | `tut status --runs` / `tut attach RUN_ID` |
| Stop / continue a completed run | `tut stop RUN_ID` / `tut resume RUN_ID` |
| Check the environment | `tut doctor` |
| Find statistics, disposal, repair, snapshot conversion or native agent diagnostics | `tut help --all` → Maintenance, observation and setup |

Run configuration commands from the Hub project root, explicitly selecting its storage directory. With the default layout:

```bash
tut config get flow_mode --root .context-hub
tut config set auto.launch_roles architect,executor,reviewer --root .context-hub
tut config set flow_mode auto --root .context-hub
```

These commands show the current mode, enable automatic starts for the listed roles, and switch to auto on the next poll. Use `manual` to switch back. For custom storage, replace `.context-hub` with the absolute storage directory used by your service.

| Key | Purpose / values | Default |
|---|---|---|
| `flow_mode` | `manual` / `auto` progression | `manual` |
| `auto.launch_roles` | Comma-separated role whitelist; empty means notify only | `[]` |
| `power.mode` | Service provisioning: `herdr` / `standalone` | `herdr` |
| `launch_mode` | Agent execution: `tui` / `detached` | `tui` |
| `usage_audit` | `off` / `on`; `up` starts the bundled usage watcher when on | `off` |
| `auto.remediate` | `off` / `enter-repress` terminal remediation | `off` |
| `review_standards` | Comma-separated local files for the reviewing agent; empty disables | Empty |
| `notify` | Notification channels and webhook URL; `config get` only, edit JSON to change | Optional object |

Use `tut assign ROLE COMMAND...` to choose the CLI for each role, or task `--cast` to choose a different CLI for one task. Fill every role needed by your flow when you save assignments in `.context-hub/config.json`. Use `tut help --all` for command options and configuration values.

## Upgrading

For a standalone installation using the default storage directory, `<project-root>/.context-hub`, upgrade from the project root in a POSIX shell. First inspect `tut status --runs` and finish affected runs or stop them with `tut stop RUN_ID`. Choose an unused backup filename, then run this chain to back up TUT’s data before installing the update:

```bash
tut down &&
tar -czf ../tut-hub-backup.tgz .context-hub &&
npm install -g take-ur-turn &&
tut --version &&
tut up &&
tut status
```

Expect a backup archive of the entire Hub storage directory, the new installed version and a reachable Hub. Include both `tasks/` and `workflow-snapshots/` in the backup. With Herdr, stop the `tut-sys` service panes, then run the backup/install/version/up/status commands inside Herdr.

The first Hub startup after an upgrade automatically migrates older tasks as needed, preserving their history and existing workflows. Each migration batch adds one project summary. With the default layout, find it with:

```bash
tut worker read project --view turn
```

Expect the project index. If this startup added a migration summary, replace `N` below with that summary’s version to read the migration counts and any failed task IDs:

```bash
tut worker read project --versions N
```

Then run the following check. If this startup added no migration summary, go straight to this check, including when the index contains only other records or reports `task not found: project`:

```bash
tut doctor
```

Expect environment and storage diagnostics. If `degraded` appears, investigate damaged or unreadable task data or workflow files. Keep the backup until verification is complete.

For custom storage, back up the entire storage directory, restart the original service with the same storage root after updating, and use `tut doctor` with that service’s existing connection settings to check it.

## Observability

Open `/board` on the Hub address reported by `tut up` (for example `http://127.0.0.1:3001/board`). The Kibitz board puts approvals first and shows warnings, deliveries, role assignments and agent runs. It refreshes every five seconds, marks the last view stale during a disconnection, and reconnects after a Hub restart. Reload when you switch to a different project.

Use `tut decide` to record a decision and `tut stop RUN_ID` to stop an agent. To inspect a run and the local environment:

```bash
tut status --runs
tut attach RUN_ID
tut doctor
```

Use `status --runs` to see saved run status and whether each process is still running, including while the Hub is offline. `attach` shows the last 50 log lines and follows new output; press Ctrl-C to close the view. `doctor` checks the connection, configuration, executables, storage and project readiness, then suggests fixes. To apply its supported dependency and build repairs, run `tut doctor --checkout /absolute/path/to/project --fix-preflight`.

## Troubleshooting & known limitations

- **Missing `context.*` tools:** run `tut status` in the intended project, check the stdio MCP setup and its project pin, then restart the connection. If localhost access is blocked in that agent session, use `tut worker read` / `tut worker publish` through an available CLI channel.
- **Port 3001 is occupied:** run `tut up` in the intended project. It finds the project’s running Hub or chooses a free Hub/Notifier pair starting at 3003/3004. Use the address it reports. For a different event port use `--event-port`; Hub and event ports must differ.
- **Startup lock errors:** if another `up` is provisioning or reclaiming a lock, wait and retry. For persistent errors, inspect the reported `.context-hub/up.lock` or `.context-hub/up.lock.reclaim`; remove only that startup lock after confirming no `tut up` is running.
- **`ALREADY_LAUNCHED`:** inspect the agent session, run log and any commands still in progress. With `launch_mode=detached` under either `power.mode=standalone` or `power.mode=herdr`, use `tut resume RUN_ID` for a completed run whose task still waits for the same role. On success, a new run continues the previous agent session and keeps its run history. If `resume` cannot continue the original session, share the output of `tut attach RUN_ID` and `tut doctor` with the person responsible for the task to decide the next step. `tut start-next --force` is rejected in detached mode. With `launch_mode=tui`, inspect the existing pane before a manual retry with `--force`.
- **Wrong agent assigned:** inspect `.context-hub/config.json` and use `tut assign` to fill the roles needed by the task. Older workspace settings are used until you save a role roster in this file.

### Windows notes

Standalone services need Node, PowerShell 5.1+ and CIM/NetTCPIP, without Herdr. `up` and `doctor` report unregistered listeners; `up --adopt --dry-run` previews verified same-workspace adoption, and `up --adopt` registers it.

Use `tut down` to stop standalone services. If it reports a missing process identity or damaged run metadata, inspect the reported processes and run `tut doctor` before retrying.

- For npm-installed agents, assign a native executable or direct Node entry; from cmd.exe, for example: `tut assign executor node "%APPDATA%/npm/node_modules/@openai/codex/codex.js"` (adjust to the installed entry).
- If PowerShell blocks scripts, run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` for that user.
- Herdr power needs a current pane or valid `HERDR_PANE_ID`; otherwise choose standalone.
- Unavailable toast falls back to a bell; Do Not Disturb can silently suppress toasts. User-level notification registration needs no administrator install.
- Herdr's Windows zip needs `vc_redist.x64`; without it the binary may exit silently.

### Known limitations

1. When a different role takes over, it starts a new agent conversation. In Herdr, consecutive rounds for the same task and role can reuse the live pane; `tut start-next TASK_ID --fresh` starts a new same-role session and can close a working pane. Follow the recovery steps above if a duplicate start reports `ALREADY_LAUNCHED`.
2. A task abandoned without `decide close` can leave its Herdr panes behind. Close those panes manually.
3. Notifications can skip intermediate states when work progresses between polls. Read the task history to reconstruct the full sequence.
4. Decision records store the author name supplied by the caller. Confirm approval with the person responsible; use notification history and the `by` field to trace the recorded decision.

## Development

To build and test from source:

```bash
git clone https://github.com/ianf-ai/take-ur-turn.git
cd take-ur-turn
npm install
npm run build
npm test
npm run typecheck
```

The build produces `dist/cli.js`. Use `npm link` to expose `tut`, or run `node dist/cli.js <subcommand>` directly.

Herdr is installed separately; this package does not distribute its code. TUT is licensed under [Apache-2.0](LICENSE).
