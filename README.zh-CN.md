# TUT — Take Ur Turn

[English](./README.md) | [简体中文](./README.zh-CN.md)

## TUT 是什么

TUT 协调使用不同模型和 CLI 的 coding agent，让你在方案作者、实现者和评审者之间交接工作时，无需亲自搬运会话。向 Host 会话描述需求，跟进 Agent 的工作，再验收或要求修改。Context Hub（上下文中心）保存共享任务历史，Notifier（通知服务）提醒你处理需要关注的事项，Kibitz 看板展示进度与交付。Agent 可在 Herdr 终端窗格中运行，也可作为本机独立进程运行。

```text
You ◄──── request / progress ────► Host conversation
                                        ↕
                                  Worker agents
                             design → build → review
                                        ↕
                            You at the approval gate
                            accept / request changes
```

## 安装与电源

前置为 Node.js ≥ 20，以及已安装、完成认证的 coding-agent CLI。安装的包自带构建好的 CLI、skill 与启动器：

```bash
npm install -g take-ur-turn
tut --version
```

预期显示已安装的包版本。后续命令在你希望 Agent 工作的项目中执行：

```bash
tut init
```

这会准备项目的本地 TUT 设置，可安全重复执行。接下来选择一条服务启动路径。

### Standalone：无需 Herdr

```bash
tut config set power.mode standalone --root .context-hub
tut config set launch_mode detached --root .context-hub
tut up
tut status
```

预期 Hub 与 Notifier 服务启动，并显示任务总览，新项目最初没有任务。重复 `up` 会复用运行中的服务。用 `tut down` 停止服务，用 `tut stop RUN_ID` 停止一次 Agent 运行。

### Herdr：终端窗格

单独安装 [Herdr](https://github.com/herdrdev/herdr)，在 Herdr 窗格内执行：

```bash
tut config set power.mode herdr --root .context-hub
tut config set launch_mode tui --root .context-hub
tut up
tut status
```

预期出现 Hub 与 Notifier 系统窗格；worker 窗格在任务轮次启动时创建。此模式下 `tut down` 会给出 Herdr 关停指引：停止 `tut-sys` 窗格。

要接收窗格状态事件，创建 `~/.config/herdr/plugins/tut-notify/herdr-plugin.toml`，内容如下。将两条命令路径替换为 Node 与已安装包的绝对路径（可用 `node -p "process.execPath"` 和 `npm root -g` 辅助定位）：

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

路径按字面值使用，不做波浪号或 shell 展开；Windows TOML 路径须使用正斜杠或转义反斜杠。链接插件并确认已启用：

```bash
herdr plugin link ~/.config/herdr/plugins/tut-notify
herdr plugin list
```

Hub 与 Notifier 运行时，启动窗格内的 Agent，检查 Notifier 日志中的事件。如果使用 `tut up --event-port PORT`，须在插件与启动器继承的环境中设置匹配的 `TUT_EVENT_PORT_URL=http://127.0.0.1:PORT/agent-event`；默认事件端口为 3002。

## 接入你的 Agent

为已安装、完成认证的 CLI 选择承担的工作。以 Codex 为例：

```bash
tut assign architect codex --sandbox workspace-write
tut assign executor codex --sandbox workspace-write
tut assign reviewer codex --sandbox workspace-write
```

预期指派保存到 `.context-hub/config.json`。下文第一个任务沿用这些指派。

**可选：自己的 CLI**。要接入自定义 CLI，依据其本地 `--help` 和 `tut agent setup`，用其可执行文件与输入格式准备 `declaration.json`，再导入并指派：

```bash
tut agent add worker-x --from declaration.json
tut assign executor binding:worker-x
```

预期声明通过校验并保存指派，后续实现轮次会使用这个 CLI。输入格式可选 argv 或 stdin，`--from -` 可从 stdin 读取声明。

Codex 的 MCP 在项目根目录通过 POSIX shell 配置：

```bash
codex mcp add tut --env "TUT_HUB_ROOT=$PWD" -- tut mcp
codex mcp get tut
```

预期出现 stdio 服务，command 为 `tut`、参数为 `["mcp"]`，`TUT_HUB_ROOT` 为本项目绝对路径。执行 `tut up` 后保持 Hub 运行，重启 Codex，再用 `/mcp` 检查服务及其 `context.*` 工具。其他客户端按各自格式设置相同的 command、参数和环境。[Codex MCP 配置指南](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)也提供 TOML 配置方式。

将 `TUT_HUB_ROOT` 设为项目目录，让 TUT 发现该项目运行中的 Hub。切换项目时更新或移除这项全局设置。

MCP 不可用时，worker 可在同一项目使用 CLI 通道：

```bash
tut worker list
tut worker skill executor
```

预期显示任务列表和实现 Agent 的工作说明。任务存在后，`tut worker read TASK_ID --view turn --position implementing` 读取工作上下文，`tut worker publish` 记录交付。完整参数见 `tut help --all`。

## 第一个任务

建任务时选择流程：

| Flow | 适用工作 | 路径 |
|---|---|---|
| `full`（默认） | 需要方案与实现的工作 | 设计 → 实现 → 评审 → 人工验收 |
| `direct` | 已有方案的实现 | 实现 → 评审 → 人工验收 |
| `solo` | 可以免评审的小改动 | 实现 → 人工验收 |
| `design` | 希望先评审再施工的方案 | 设计 → 评审 → 人工采纳；没有实现轮 |

在默认 manual 模式下，先建一个小任务：

```bash
tut create --title "Clarify the application welcome text" \
  --description "Improve the application's welcome text. Acceptance: explain the change and run the application's existing checks." \
  --creator your-name --role human --flow solo
```

预期返回 `task_id`、`implementing` 状态和版本 0。将下面的 `TASK_ID` 替换为该 ID，`your-name` 替换为你的名字：

```bash
tut start-next TASK_ID
tut status
```

预期实现 Agent 按设置时选择的运行方式，在终端窗格或独立进程中启动。包含更多轮次的流程，每次等待 Agent 时执行 `tut start-next TASK_ID`。auto 模式下，Notifier 启动你已启用的岗位，并在需要你审批时暂停。评审可以将工作打回修改。要实现已采纳的方案，可另建 direct 任务，并在描述中引用设计任务。

任务到达 `pending_approval` 时，在 `up` 报告的 Hub 地址打开 `/board` 阅读交付，再记录决定：

```bash
tut decide TASK_ID --decision approve --by your-name
```

预期任务关闭。用 `--decision reject --reason "what must change"` 打回工作，或用 `--decision close --reason "why work is ending"` 在任意阶段结束任务。验收后如需继续修改，再建一个任务。

## Host 模式

执行 `tut init` 后，在项目中开启交互式 Agent 会话，输入 `Act as TUT Host and drive this task end to end: <request>`，引导它加载 `tut skill host`。描述你希望得到的结果，Host 会检查环境、协助定义验收标准，并在每次建任务前请你确认。它启动 Agent、跟进进度，再把结果带回给你。工作者 Agent 产出并记录方案、实现、评审与修订。到了审批节点，检查交付，再告诉 Host 是验收、要求修改，还是结束任务。auto 模式会自动启动下一位已启用的 Agent，Host 则聚焦需要你决定或关注的问题。

## 日常命令与配置

`tut help` 显示人的五条命令；`tut help --all` 增加 Host、Worker、Maintenance 分组及完整选项。

| 我想…… | 命令 |
|---|---|
| 启动 / 停止服务 | `tut up` / `tut down` |
| 看任务 / 阅读交付 | `tut status` / 打开 Hub 的 `/board` |
| 验收、打回或结束工作 | `tut decide TASK_ID --decision approve\|reject\|close --by your-name` |
| 检查 run / 跟踪日志 | `tut status --runs` / `tut attach RUN_ID` |
| 停止 / 延续已完成的 run | `tut stop RUN_ID` / `tut resume RUN_ID` |
| 检查环境 | `tut doctor` |
| 查统计、清理、修复、快照转换或 Agent 原生诊断 | `tut help --all` → Maintenance, observation and setup |

在 Hub 项目根执行配置命令，显式选择其存储目录。默认布局下：

```bash
tut config get flow_mode --root .context-hub
tut config set auto.launch_roles architect,executor,reviewer --root .context-hub
tut config set flow_mode auto --root .context-hub
```

这些命令显示当前模式、为所列岗位启用自动启动，并在下次轮询切换为 auto。用 `manual` 切回。使用自定义存储时，将 `.context-hub` 替换为服务实际使用的存储目录绝对路径。

| 键 | 用途 / 值 | 默认 |
|---|---|---|
| `flow_mode` | `manual` / `auto` 推进 | `manual` |
| `auto.launch_roles` | 逗号分隔岗位白名单；空则只通知 | `[]` |
| `power.mode` | 服务供给：`herdr` / `standalone` | `herdr` |
| `launch_mode` | Agent 执行：`tui` / `detached` | `tui` |
| `usage_audit` | `off` / `on`；on 时 `up` 启动随包用量 watcher | `off` |
| `auto.remediate` | `off` / `enter-repress` 终端补救 | `off` |
| `review_standards` | 供评审 Agent 读取的逗号分隔本地文件；空则禁用 | 空 |
| `notify` | 通知通道与 webhook URL；`config get` 只读，修改须编辑 JSON | 可选对象 |

用 `tut assign ROLE COMMAND...` 为各岗位选择 CLI，或用任务的 `--cast` 为单个任务另选 CLI。向 `.context-hub/config.json` 保存指派时，填齐所选流程需要的岗位。命令选项与配置值见 `tut help --all`。

## 升级

对于使用默认存储目录 `<项目根>/.context-hub` 的 standalone 安装，在项目根通过 POSIX shell 升级。先用 `tut status --runs` 检查受影响的运行，完成它们或用 `tut stop RUN_ID` 停止。选择尚未使用的备份文件名，再运行下面的命令链，先备份 TUT 数据，再安装更新：

```bash
tut down &&
tar -czf ../tut-hub-backup.tgz .context-hub &&
npm install -g take-ur-turn &&
tut --version &&
tut up &&
tut status
```

预期产生整个 Hub 存储目录的备份归档、显示新安装版本且 Hub 可达。备份须包含 `tasks/` 和 `workflow-snapshots/`。Herdr 模式先停止 `tut-sys` 服务窗格，再于 Herdr 内执行备份、安装、查看版本、启动及查看状态的命令。

升级后首次启动 Hub，会按需自动迁移旧任务，保留其历史与已有流程。每批迁移新增一条项目摘要。默认布局下，用下面的命令查找：

```bash
tut worker read project --view turn
```

预期显示项目索引。如果本次启动新增了迁移摘要，将其版本号填入下面的命令，以该数字替换 `N`，读取迁移数量及失败任务 ID：

```bash
tut worker read project --versions N
```

随后运行下面的检查。如果本次启动没有新增迁移摘要，直接执行此检查，包括索引只有其他记录或报告 `task not found: project` 的情况：

```bash
tut doctor
```

预期显示环境与存储诊断。如果出现 `degraded`，检查损坏或不可读的任务数据或流程文件。核验完成前保留备份。

使用自定义存储时，备份整个存储目录，更新后以相同存储根重启原服务，再沿用该服务的连接设置运行 `tut doctor` 核对。

## 观测

在 `tut up` 报告的 Hub 地址打开 `/board`（例如 `http://127.0.0.1:3001/board`）。Kibitz 看板置顶审批，展示告警、交付、岗位指派与 Agent 运行。每五秒刷新，断连时标记上次视图已过期，Hub 重启后重新连接。切换项目时重新加载。

用 `tut decide` 记录决定，用 `tut stop RUN_ID` 停止 Agent。要查看运行与本机环境：

```bash
tut status --runs
tut attach RUN_ID
tut doctor
```

用 `status --runs` 查看已保存的运行状态与进程是否仍在运行，Hub 离线时也可使用。`attach` 显示最后 50 行日志并跟踪新增输出，按 Ctrl-C 关闭视图。`doctor` 检查连接、配置、可执行文件、存储与项目准备情况，并给出修复建议。要应用其支持的依赖与构建修复，运行 `tut doctor --checkout /absolute/path/to/project --fix-preflight`。

## 故障排查与已知限制

- **缺少 `context.*` 工具**：在目标项目执行 `tut status`，检查 stdio MCP 设置及项目钉扎，再重启连接。Agent 会话的 localhost 访问被阻止时，通过可用 CLI 通道使用 `tut worker read` / `tut worker publish`。
- **3001 端口被占**：在目标项目执行 `tut up`。它会找到项目运行中的 Hub，或从 3003/3004 起选择空闲的 Hub/Notifier 端口对。使用它报告的地址。事件端口用 `--event-port` 更改；Hub 与事件端口必须不同。
- **启动锁错误**：其他 `up` 正在供给或回收锁时，等待后重试。持续报错时检查所报告的 `.context-hub/up.lock` 或 `.context-hub/up.lock.reclaim`；确认没有 `tut up` 运行后，只移除该启动锁。
- **`ALREADY_LAUNCHED`**：检查 Agent 会话、运行日志和仍在执行的命令。`launch_mode=detached` 时，无论 `power.mode=standalone` 还是 `power.mode=herdr`，若运行已完成且任务仍等待同一岗位，使用 `tut resume RUN_ID`。成功后，新运行延续之前的 Agent 会话并保留运行历史。若 `resume` 无法继续原会话，将 `tut attach RUN_ID` 与 `tut doctor` 的输出交给任务负责人决定下一步。detached 模式拒绝 `tut start-next --force`。`launch_mode=tui` 时，先检查已有窗格，再用 `--force` 手动重试。
- **指派的 Agent 不对**：检查 `.context-hub/config.json`，用 `tut assign` 填齐任务需要的岗位。在此文件保存岗位名单前，会使用旧 workspace 设置。

### Windows 说明

standalone 服务要求 Node、PowerShell 5.1+ 和 CIM/NetTCPIP，无需 Herdr。`up` 与 `doctor` 报告未注册监听者；`up --adopt --dry-run` 预览经核验的同工作区采纳，`up --adopt` 才注册。

用 `tut down` 停止 standalone 服务。如果报告进程身份缺失或运行元数据损坏，检查所报告的进程并运行 `tut doctor`，再重试。

- 为 npm 安装的 Agent 指派原生可执行文件或直接 Node 入口。例如从 cmd.exe 执行：`tut assign executor node "%APPDATA%/npm/node_modules/@openai/codex/codex.js"`（按已安装入口调整）。
- PowerShell 拦脚本时，为当前用户执行 `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`。
- Herdr 电源需要当前窗格或有效 `HERDR_PANE_ID`，否则选择 standalone。
- toast 不可用时退回 bell；免打扰模式可静默抑制 toast。用户级通知注册不需要管理员安装。
- Herdr 的 Windows zip 需要 `vc_redist.x64`；缺失时二进制可能静默退出。

### 已知限制

1. 换一个岗位接手时，会开启新的 Agent 会话。Herdr 中同任务同岗位的连续轮次可复用活动窗格，`tut start-next TASK_ID --fresh` 会开启新的同岗位会话，可能关闭工作中的窗格。重复启动若报告 `ALREADY_LAUNCHED`，按上面的恢复步骤处理。
2. 未 `decide close` 就遗弃的任务可能留下 Herdr 窗格。手工关闭这些窗格。
3. 工作在两次轮询之间推进时，通知可能跳过中间状态。阅读任务历史可还原完整顺序。
4. 决定记录保存调用者提供的作者名。向负责人确认验收决定，并用通知历史与 `by` 字段追溯记录。

## 开发

从源码构建并测试：

```bash
git clone https://github.com/ianf-ai/take-ur-turn.git
cd take-ur-turn
npm install
npm run build
npm test
npm run typecheck
```

构建产生 `dist/cli.js`。用 `npm link` 暴露 `tut`，或直接执行 `node dist/cli.js <subcommand>`。

Herdr 需单独安装，本包不分发其代码。TUT 使用 [Apache-2.0](LICENSE) 许可。
