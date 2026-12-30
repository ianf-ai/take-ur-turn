import { frozenTask } from '../../helpers/frozen-workflow.js';
import { fixtureExecutable } from "../../helpers/executable.js";
// Endpoint ownership/discovery is exercised with real HTTP in rig-discovery.test.ts.
vi.mock("../../../src/core/rig/discovery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/core/rig/discovery.js")>()),
  resolveCliHubUrl: async (url: string) => url,
  resolveNotifierPort: async () => 3002,
}));

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { rm } from "node:fs/promises";
import path from "node:path";

// The context-subcommand handler tests mock ONLY the hub-client layer: their
// frozen parse shapes carry no --url, so the handlers always target the
// default hub URL — not reachable in tests. The real client against a real
// hub is covered in test/integration/hub/hub-client.test.ts; mode/start-next take --url and
// are tested against a real server below.
vi.mock("../../../src/core/hub-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/core/hub-client.js")>()),
  hubCreate: vi.fn(),
  hubPublish: vi.fn(),
  hubRead: vi.fn(),
  hubList: vi.fn(),
  hubDecide: vi.fn(),
}));

// The notify-clamp tests below need the handler boundary without running a
// real Notifier loop — mock runNotify only, everything else stays real.
vi.mock("../../../src/app/notifier/notifier.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/app/notifier/notifier.js")>()),
  runNotify: vi.fn(),
}));

import { USAGE, main, parseArgs, notifyHealthy, DEFAULT_HUB_URL, DEFAULT_EVENT_PORT, CLI_FETCH_TIMEOUT_MS } from "../../../src/cli.js";
import { hubCreate, hubDecide, hubList, hubPublish, hubRead, HubError } from "../../../src/core/hub-client.js";
import { Notifier, runNotify } from "../../../src/core/notifier/notifier.js";
import { startServer, type RunningServer } from "../../../src/app/server.js";
import { Store } from "../../../src/hub/store.js";
import http from "node:http";
import { readFileSync } from "node:fs";
import * as discovery from "../../../src/core/rig/discovery.js";
import { RunStore } from "../../../src/core/run/store.js";

/**
 * Hermetic workspace chain for agent-resolving handler tests: chdir into
 * an empty temp project root (no L1 file) and pin TUT_USER_CONFIG_DIR to
 * an empty temp dir (no L2 file) — resolution falls
 * to the built-in DEFAULT_ROLES regardless of the repo's live config or the
 * machine's user-level config. The launch.sh subprocess inherits both (cwd
 * is irrelevant to the script — its chain rides TUT_PROJECT_ROOT/anchor —
 * and TUT_USER_CONFIG_DIR rides the env).
 */
async function withCleanChain<T>(fn: () => Promise<T>): Promise<T> {
  const prevCwd = process.cwd();
  const prevUserDir = process.env.TUT_USER_CONFIG_DIR;
  const prevHerdr = process.env.TUT_HERDR_EXECUTABLE;
  const prevPath = process.env.PATH;
  const prevPanes = process.env.TUT_HERDR_PANES;
  const tmp = mkdtempSync(path.join(os.tmpdir(), "tut-cli-chain-"));
  process.chdir(tmp);
  // The start-next door routes on the rig's launch_mode: these are the tui-side
  // fixtures (pane chain); the headless side lives in test/lanes/detached/start-next-headless.test.ts.
  mkdirSync(path.join(tmp, ".context-hub"), { recursive: true });
  writeFileSync(path.join(tmp, ".context-hub", "config.json"), '{"flow_mode":"manual","launch_mode":"tui"}\n', "utf8");
  process.env.TUT_USER_CONFIG_DIR = path.join(tmp, "user-config");
  process.env.PATH = [path.resolve(import.meta.dirname, "../../bin"), prevPath].join(path.delimiter);
  process.env.TUT_HERDR_EXECUTABLE = fixtureExecutable(path.resolve(import.meta.dirname, "../../bin/herdr"));
  process.env.TUT_HERDR_PANES = "[]";
  try {
    return await fn();
  } finally {
    process.chdir(prevCwd);
    if (prevUserDir === undefined) delete process.env.TUT_USER_CONFIG_DIR;
    else process.env.TUT_USER_CONFIG_DIR = prevUserDir;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevHerdr === undefined) delete process.env.TUT_HERDR_EXECUTABLE;
    else process.env.TUT_HERDR_EXECUTABLE = prevHerdr;
    if (prevPanes === undefined) delete process.env.TUT_HERDR_PANES;
    else process.env.TUT_HERDR_PANES = prevPanes;
    await rm(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
}

// Migrated from http.test.ts and extended to the
// nine-command parser with both flag forms, plus the handler-wiring
// tests.

describe("cli arg parsing (pure parseArgs)", () => {
  it("parses serve with --port and --root", () => {
    expect(parseArgs(["serve", "--port", "4123", "--root", "/tmp/hub"])).toEqual({
      command: "serve",
      port: 4123,
      root: "/tmp/hub",
    });
  });

  it("serves with --port=0 (equals form, ephemeral port)", () => {
    expect(parseArgs(["serve", "--port=0"])).toEqual({
      command: "serve",
      port: 0,
      root: ".context-hub",
    });
  });

  it("defaults root to .context-hub and leaves port undefined", () => {
    expect(parseArgs(["serve"])).toEqual({ command: "serve", root: ".context-hub" });
  });

  it("usage on no arguments", () => {
    expect(parseArgs([])).toEqual({ command: "usage" });
  });

  it.each(["--version", "-v"])("parses the standalone version flag %s", (flag) => {
    expect(parseArgs([flag])).toEqual({ command: "version" });
  });

  it("keeps version subcommands, flag values and unrelated flags unsupported", () => {
    for (const first of ["version", "--version=1", "--verbose", "-V"]) {
      expect(parseArgs([first])).toEqual({ command: "usage", error: `unknown command: ${first}` });
    }
    expect(parseArgs(["serve", "--version"])).toEqual({ command: "usage", error: "unknown argument: --version" });
    expect(parseArgs(["--version", "--json"]).command).toBe("usage");
  });

  it("usage on unknown command", () => {
    expect(parseArgs(["bogus"])).toEqual({ command: "usage", error: "unknown command: bogus" });
  });

  it("usage on unknown flag", () => {
    expect(parseArgs(["serve", "--nope"])).toEqual({ command: "usage", error: "unknown argument: --nope" });
  });

  it("usage on missing or non-numeric --port value", () => {
    expect(parseArgs(["serve", "--port"])).toEqual({
      command: "usage",
      error: "--port requires a value",
    });
    expect(parseArgs(["serve", "--port", "abc"]).command).toBe("usage");
  });

  it("usage on missing --root value", () => {
    expect(parseArgs(["serve", "--root"])).toEqual({ command: "usage", error: "--root requires a value" });
  });

  // --- notify -----------------------------------------------------------------

  it("notify defaults url/interval/event-port/stall-timeout", () => {
    expect(parseArgs(["notify"])).toEqual({
      command: "notify",
      url: "http://127.0.0.1:3001",
      interval: 5,
      eventPort: 3002,
      stallTimeoutMin: 30,
    });
  });

  it("notify overrides all flags, equals form included", () => {
    expect(parseArgs(["notify", "--url", "http://127.0.0.1:9/", "--interval=1", "--event-port", "3100", "--stall-timeout", "5"])).toEqual({
      command: "notify",
      url: "http://127.0.0.1:9/",
      interval: 1,
      eventPort: 3100,
      stallTimeoutMin: 5,
    });
  });

  it("listener --event-port rejects 0 consistently for notify and up", () => {
    const expected = { command: "usage", error: "--event-port requires a positive integer, got: 0" };
    expect(parseArgs(["notify", "--event-port", "0"])).toEqual(expected);
    expect(parseArgs(["up", "--event-port=0"])).toEqual(expected);
  });

  it("notify accepts a configurable launch→working short fuse", () => {
    expect(parseArgs(["notify", "--working-timeout=17"])).toEqual({
      command: "notify",
      url: "http://127.0.0.1:3001",
      interval: 5,
      eventPort: 3002,
      stallTimeoutMin: 30,
      workingTimeoutSec: 17,
    });
    expect(parseArgs(["notify", "--launch-working-timeout", "19"])).toMatchObject({
      command: "notify",
      workingTimeoutSec: 19,
    });
  });

  // --- mode / start-next -------------------------------------------------------

  it("mode parses both values and validates", () => {
    expect(parseArgs(["mode", "auto"])).toEqual({ command: "mode", mode: "auto", url: "http://127.0.0.1:3001" });
    expect(parseArgs(["mode", "manual", "--url", "http://x:1"])).toEqual({ command: "mode", mode: "manual", url: "http://x:1" });
    expect(parseArgs(["mode", "banana"]).command).toBe("usage");
    expect(parseArgs(["mode"]).command).toBe("usage");
  });

  it("start-next parses task_id and flags; no-arg is valid", () => {
    expect(parseArgs(["start-next", "auth-refactor"])).toEqual({
      command: "start-next",
      task_id: "auth-refactor",
      url: "http://127.0.0.1:3001",
      force: false,
      fresh: false,
    });
    expect(parseArgs(["start-next", "auth-refactor", "--force"])).toEqual({
      command: "start-next",
      task_id: "auth-refactor",
      url: "http://127.0.0.1:3001",
      force: true,
      fresh: false,
    });
    expect(parseArgs(["start-next", "auth-refactor", "--force=1"]).command).toBe("usage");
    expect(parseArgs(["start-next", "auth-refactor", "--force", "extra"])).toEqual({
      command: "usage",
      error: "unexpected argument: extra",
    });
    expect(parseArgs(["start-next"])).toEqual({
      command: "start-next",
      url: "http://127.0.0.1:3001",
      force: false,
      fresh: false,
    });
  });

  // --- context commands --------------------------------------------------------

  it("create requires all four flags", () => {
    expect(parseArgs(["create", "--title", "T", "--description", "D", "--creator", "C", "--role", "R"])).toEqual({
      command: "create",
      title: "T",
      description: "D",
      creator: "C",
      role: "R",
    });
    expect(parseArgs(["create", "--title", "T"]).command).toBe("usage");
  });

  it("create parses --flow in both forms and validates the enum", () => {
    expect(parseArgs(["create", "--title", "T", "--description", "D", "--creator", "C", "--role", "R", "--flow", "direct"])).toEqual({
      command: "create",
      title: "T",
      description: "D",
      creator: "C",
      role: "R",
      flow: "direct",
    });
    expect(parseArgs(["create", "--title", "T", "--description", "D", "--creator", "C", "--role", "R", "--flow=solo"])).toEqual({
      command: "create",
      title: "T",
      description: "D",
      creator: "C",
      role: "R",
      flow: "solo",
    });
    // full is explicit-able too; absent stays absent (default)
    const fullExplicit = parseArgs(["create", "--title", "T", "--description", "D", "--creator", "C", "--role", "R", "--flow", "full"]);
    expect(fullExplicit.command === "create" && fullExplicit.flow).toBe("full");
    const fullDefault = parseArgs(["create", "--title", "T", "--description", "D", "--creator", "C", "--role", "R"]);
    expect(fullDefault.command === "create" && fullDefault.flow).toBeUndefined();
    expect(
      parseArgs(["create", "--title", "T", "--description", "D", "--creator", "C", "--role", "R", "--flow", "turbo"]),
    ).toEqual({ command: "usage", error: "--flow must be full|direct|solo|design, got: turbo" });
  });

  it("publish parses positional + flags, both forms, commits split", () => {
    const parsed = parseArgs([
      "publish", "auth-refactor",
      "--role", "executor", "--content-type=code_changes", "--summary", "done",
      "--body", "the body", "--commits", "a1b2c3d, e4f5a6b",
      "--ref-version", "3", "--expected-version=2", "--agent", "pi", "--model", "glm",
    ]);
    expect(parsed).toEqual({
      command: "publish",
      task_id: "auth-refactor",
      role: "executor",
      content_type: "code_changes",
      summary: "done",
      body: "the body",
      commits: ["a1b2c3d", "e4f5a6b"],
      refVersion: 3,
      expectedVersion: 2,
      agent: "pi",
      model: "glm",
    });
  });

  it("publish accepts --payload-file instead of --body", () => {
    const parsed = parseArgs(["publish", "t1", "--role", "r", "--content-type", "note", "--summary", "s", "--payload-file", "/tmp/b.md"]);
    expect(parsed.command === "publish" && parsed.payloadFile).toBe("/tmp/b.md");
    expect(parsed.command === "publish" && parsed.body).toBeUndefined();
  });

  it("publish rejects missing/mutually-exclusive body forms and bad numbers", () => {
    const base = ["publish", "t1", "--role", "r", "--content-type", "note", "--summary", "s"];
    expect(parseArgs([...base]).command).toBe("usage");
    expect(parseArgs([...base, "--body", "b", "--payload-file", "f"]).command).toBe("usage");
    expect(parseArgs([...base, "--body", "b", "--ref-version", "x"]).command).toBe("usage");
    expect(parseArgs(["publish", "--role", "r", "--content-type", "t", "--summary", "s", "--body", "b"]).command).toBe("usage");
  });

  it("read parses --json boolean and --since-version", () => {
    expect(parseArgs(["read", "t1", "--json"])).toEqual({ command: "read", task_id: "t1", json: true });
    expect(parseArgs(["read", "t1", "--since-version", "3", "--json"])).toEqual({
      command: "read",
      task_id: "t1",
      sinceVersion: 3,
      json: true,
    });
    expect(parseArgs(["read", "t1", "--json=1"]).command).toBe("usage");
  });

  it("list parses optional status and json", () => {
    expect(parseArgs(["list"])).toEqual({ command: "list", json: false });
    expect(parseArgs(["list", "--status", "implementing", "--json"])).toEqual({ command: "list", status: "implementing", json: true });
  });

  it("status takes no positionals and only the --json boolean", () => {
    expect(parseArgs(["status"])).toEqual({ command: "status", json: false });
    expect(parseArgs(["status", "--json"])).toEqual({ command: "status", json: true });
    expect(parseArgs(["status", "extra"])).toEqual({ command: "usage", error: "unexpected argument: extra" });
    expect(parseArgs(["status", "--nope"])).toEqual({ command: "usage", error: "unknown argument: --nope" });
    expect(parseArgs(["status", "--json=1"]).command).toBe("usage");
    expect(parseArgs(["status", "--status", "x"]).command).toBe("usage"); // list's flag is not status's
  });

  it("decide validates decision enum and requires by", () => {
    expect(parseArgs(["decide", "t1", "--decision", "approve", "--by", "alice", "--reason", "ok"])).toEqual({
      command: "decide",
      task_id: "t1",
      decision: "approve",
      by: "alice",
      reason: "ok",
    });
    expect(parseArgs(["decide", "t1", "--decision", "bogus", "--by", "alice"]).command).toBe("usage");
    expect(parseArgs(["decide", "t1", "--decision", "close"]).command).toBe("usage");
  });

  it("ack parses the task_id positional and optional --note in both forms", () => {
    expect(parseArgs(["ack", "t1"])).toEqual({ command: "ack", task_id: "t1" });
    expect(parseArgs(["ack", "t1", "--note", "checked the duplicate-version warning"])).toEqual({
      command: "ack",
      task_id: "t1",
      note: "checked the duplicate-version warning",
    });
    expect(parseArgs(["ack", "t1", "--note=fixed by hand"])).toEqual({
      command: "ack",
      task_id: "t1",
      note: "fixed by hand",
    });
  });

  it("ack usage errors: missing/extra positional, unknown flag, missing/duplicate/empty note", () => {
    expect(parseArgs(["ack"])).toEqual({ command: "usage", error: "ack requires a task_id" });
    expect(parseArgs(["ack", "t1", "extra"])).toEqual({ command: "usage", error: "unexpected argument: extra" });
    expect(parseArgs(["ack", "t1", "--json"])).toEqual({ command: "usage", error: "unknown argument: --json" });
    expect(parseArgs(["ack", "t1", "--note"])).toEqual({ command: "usage", error: "--note requires a value" });
    expect(parseArgs(["ack", "t1", "--note", "a", "--note", "b"]).command).toBe("usage");
    expect(parseArgs(["ack", "t1", "--note="])).toEqual({
      command: "usage",
      error: "--note requires a non-empty value",
    });
    expect(parseArgs(["ack", "t1", "--note", ""])).toEqual({
      command: "usage",
      error: "--note requires a non-empty value",
    });
  });

  it("rejects duplicate flags", () => {
    expect(parseArgs(["serve", "--port", "1", "--port", "2"]).command).toBe("usage");
  });

  it("rejects extra positionals with 'unexpected argument'", () => {
    expect(parseArgs(["mode", "auto", "extra"])).toEqual({ command: "usage", error: "unexpected argument: extra" });
    expect(parseArgs(["start-next", "t1", "extra"])).toEqual({ command: "usage", error: "unexpected argument: extra" });
    expect(parseArgs(["read", "t1", "extra", "--json"])).toEqual({ command: "usage", error: "unexpected argument: extra" });
    expect(parseArgs(["decide", "t1", "extra", "--decision", "approve", "--by", "alice"])).toEqual({
      command: "usage",
      error: "unexpected argument: extra",
    });
    expect(parseArgs(["publish", "t1", "extra", "--role", "r", "--content-type", "note", "--summary", "s", "--body", "b"])).toEqual({
      command: "usage",
      error: "unexpected argument: extra",
    });
  });

  it("USAGE documents all eighteen subcommands", () => {
    for (const cmd of ["serve", "notify", "mode", "config", "start-next", "watch", "create", "publish", "read", "list", "status", "decide", "ack", "assign", "up", "down", "skill", "init"]) {
      expect(USAGE).toContain(`tut ${cmd}`);
    }
  });
});

// --- handler wiring -----------------------------------------------------------------

/** Capture process stdout/stderr into strings for the duration of a handler run. */
function captureIo(): { out: () => string; err: () => string; restore: () => void } {
  let outText = "";
  let errText = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    outText += String(chunk);
    return true;
  });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    errText += String(chunk);
    return true;
  });
  return { out: () => outText, err: () => errText, restore: () => { out.mockRestore(); err.mockRestore(); } };
}

describe('first-class help and permanent aliases', () => {
  it.each([false, true])('help (all=%s) succeeds offline without resolving a rig', async all => {
    const locate = vi.spyOn(discovery, 'resolveRigRoot').mockImplementation(() => { throw new Error('unexpected rig access'); });
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    const io = captureIo();
    try {
      expect(await main(all ? ['help', '--all'] : ['help'])).toBe(0);
      expect(io.err()).toBe('');
      if (all) {
        for (const command of ['publish', 'read', 'list', 'watch', 'skill']) expect(io.out()).toContain(`tut worker ${command}`);
        for (const group of ['Human (人的手)', 'Host (Host 的手)', 'Worker (worker 的手)', 'Maintenance, observation and setup (维修·观察·一次性)']) expect(io.out()).toContain(`${group}:`);
        for (const kind of ['run', 'meta', 'record']) expect(io.out()).toContain(`tut repair ${kind}`);
        expect(io.out()).toContain('tut status --tasks');
        expect(io.out()).toContain('tut config set flow_mode');
        expect(io.out()).not.toMatch(/^  tut live-view/m);
        expect(io.out()).toContain('live-view is deprecated');
      } else {
        expect([...io.out().matchAll(/^  tut (\S+)/gm)].map(match => match[1])).toEqual([
          'up', 'down', 'status', 'decide', 'doctor',
        ]);
        expect(io.out()).toContain('tut help --all');
      }
      expect(locate).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally { io.restore(); locate.mockRestore(); fetch.mockRestore(); }
  });

  it.each([['help', '--all=1'], ['help', '--all', '--all'], ['help', 'publish'], ['help', '--unknown']])('rejects malformed help: %j', (...argv) => {
    expect(parseArgs(argv).command).toBe('usage');
  });

  it('worker paths share parsing and diagnostics with the bare APIs', () => {
    const invocations = [
      ['publish', 't1', '--role', 'executor', '--content-type', 'note', '--summary', 's', '--body', 'b', '--url=http://hub.test'],
      ['publish', 't1', '--role', 'executor', '--intent', 'deliver', '--summary', 's', '--body', 'b', '--expected-version=1', '--catalog-version=hash', '--code-changed=false', '--no-code-reason=checked'],
      ['read', 't1', '--view=turn', '--position=implementing', '--json', '--url=http://hub.test'],
      ['read', 'project', '--versions=1,3', '--json'],
      ['list', '--status=implementing', '--json'],
      ['watch', 't1', '--interval=2'],
      ['skill', 'executor', '--task=t1'],
      ['publish'], ['read', 't1', '--unknown'],
    ];
    for (const argv of invocations) expect(parseArgs(['worker', ...argv])).toEqual(parseArgs(argv));
    for (const command of ['', 'worker', 'decide', 'create', 'stop']) expect(parseArgs(['worker', command]).command).toBe('usage');
  });

  it('launch shorthand shares start-next selection, while explicit role and internal forms retain their argv', () => {
    for (const args of [[], ['t1'], ['--fresh', 't1'], ['t1', '--force', '--fresh', '--url=http://hub.test']]) {
      expect(parseArgs(['launch', ...args])).toEqual(parseArgs(['start-next', ...args]));
    }
    for (const args of [['t1', 'executor', 'codex', '--model', 'm'], ['--fresh', 't1', 'executor'], ['--cleanup', 't1'], ['--help'], ['--invocation', '{"kind":"round"}']]) {
      expect(parseArgs(['launch', ...args])).toEqual({ command: 'launch', args });
    }
  });

  it.each([false, true])('status --runs matches ps offline output and errors (json=%s)', async json => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'tut-cli-status-runs-'));
    const locate = vi.spyOn(discovery, 'resolveRigRoot').mockReturnValue(tmp);
    const discover = vi.spyOn(discovery, 'resolveCliHubUrl').mockRejectedValue(new Error('unexpected discovery'));
    const flags = json ? ['--json'] : [];
    const capture = async (argv: string[]) => {
      const io = captureIo();
      try { return { code: await main(argv), out: io.out(), err: io.err() }; }
      finally { io.restore(); }
    };
    try {
      const empty = await capture(['status', '--runs', ...flags]);
      expect(empty.code).toBe(0);
      expect(empty).toEqual(await capture(['ps', ...flags]));
      // A reserved run without metadata must remain an explicit error in both views.
      new RunStore(tmp).create();
      const incomplete = await capture(['status', ...flags, '--runs']);
      expect(incomplete.code).toBe(1);
      expect(incomplete).toEqual(await capture(['ps', ...flags]));
      expect(discover).not.toHaveBeenCalled();
    } finally { locate.mockRestore(); discover.mockRestore(); rmSync(tmp, { recursive: true, force: true }); }
  });

  it('status --runs rejects ambiguous Hub options and malformed flags', () => {
    for (const args of [['--runs', '--url=http://hub.test'], ['--runs', '--runs'], ['--runs=1'], ['--runs', '--json=1'], ['--runs', 'task']]) {
      expect(parseArgs(['status', ...args]).command).toBe('usage');
    }
  });

  it('status --tasks shares list parsing while preserving the default status grammar', () => {
    for (const args of [[], ['--json'], ['--status=closed', '--url=http://hub.test'], ['--unknown'], ['extra']]) {
      expect(parseArgs(['status', '--tasks', ...args])).toEqual(parseArgs(['list', ...args]));
    }
    for (const args of [['--tasks', '--runs'], ['--tasks', '--tasks'], ['--tasks=1'], ['--status=closed'], ['--runs', '--status=closed']]) expect(parseArgs(['status', ...args]).command).toBe('usage');
  });

  it('repair namespaces retain legacy parsing, arguments and diagnostics', () => {
    for (const [kind, legacy, args] of [
      ['run', 'repair-run', ['20261204T000000000Z-01234567']],
      ['meta', 'repair-meta', ['t1', '--title=Rebuilt', '--flow=direct', '--url=http://hub.test']],
      ['record', 'recover-record', ['t1', 'v003.note.json', '--from=/tmp/original.json', '--source=backup', '--url=http://hub.test']],
    ] as const) {
      for (const tail of [args, [], ['--help'], [...args, '--unknown']]) expect(parseArgs(['repair', kind, ...tail])).toEqual(parseArgs([legacy, ...tail]));
    }
    for (const kind of ['', 'other', 'repair']) expect(parseArgs(['repair', kind]).command).toBe('usage');
  });
});

describe("offline version flags", () => {
  it.each(["--version", "-v"])("%s reads the installed manifest without accessing a rig", async (flag) => {
    const cwd = process.cwd();
    const tmp = mkdtempSync(path.join(os.tmpdir(), "tut-cli-version-"));
    // A caller's manifest and broken storage must have no bearing on version.
    writeFileSync(path.join(tmp, 'package.json'), '{"version":"99.0.0"}');
    mkdirSync(path.join(tmp, '.context-hub'));
    writeFileSync(path.join(tmp, '.context-hub', 'config.json'), 'broken JSON');
    const locate = vi.spyOn(discovery, 'resolveRigRoot').mockImplementation(() => { throw new Error('unexpected rig access'); });
    const discover = vi.spyOn(discovery, 'resolveCliHubUrl').mockImplementation(async () => { throw new Error('unexpected Hub discovery'); });
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    const io = captureIo();
    try {
      process.chdir(tmp);
      const manifest = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string };
      expect(await main([flag])).toBe(0);
      expect(io.out()).toBe(`${manifest.version}\n`);
      expect(io.err()).toBe('');
      expect(locate).not.toHaveBeenCalled();
      expect(discover).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(readdirSync(path.join(tmp, '.context-hub'))).toEqual(['config.json']);
      expect(readFileSync(path.join(tmp, '.context-hub', 'config.json'), 'utf8')).toBe('broken JSON');
    } finally {
      process.chdir(cwd);
      io.restore();
      locate.mockRestore();
      discover.mockRestore();
      fetch.mockRestore();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("context handlers (hub-client mocked: wiring + output contract)", () => {
  let io: ReturnType<typeof captureIo>;

  beforeEach(() => {
    for (const fn of [hubCreate, hubPublish, hubRead, hubList, hubDecide]) {
      vi.mocked(fn).mockReset();
    }
    io = captureIo();
  });

  afterEach(() => {
    io.restore();
  });

  it.each(['publish', 'worker publish'])('%s forwards identical payloads and reports Hub failures', async route => {
    const args = [...route.split(' '), 't1', '--role', 'executor', '--content-type', 'note', '--summary', 'checked', '--body', 'evidence', '--url=http://hub.test'];
    vi.mocked(hubPublish).mockResolvedValueOnce({ task_id: 't1', version: 2 });
    expect(await main(args)).toBe(0);
    expect(io.out()).toBe('{"task_id":"t1","version":2}\n');
    expect(hubPublish).toHaveBeenLastCalledWith('http://hub.test', {
      task_id: 't1', role: 'executor', content_type: 'note', payload: { summary: 'checked', body: 'evidence' },
    });
    vi.mocked(hubPublish).mockRejectedValueOnce(new Error('write failed'));
    expect(await main(args)).toBe(1);
    expect(io.err()).toContain('write failed');
  });

  it("create calls hubCreate on the default URL and prints compact JSON", async () => {
    vi.mocked(hubCreate).mockResolvedValue({ task_id: "wire-task", status: "designing", version: 0 });

    const code = await main(["create", "--title", "Wire Task", "--description", "D", "--creator", "C", "--role", "R"]);

    expect(code).toBe(0);
    expect(io.out()).toBe('{"task_id":"wire-task","status":"designing","version":0}\n');
    expect(vi.mocked(hubCreate)).toHaveBeenCalledWith("http://127.0.0.1:3001", {
      title: "Wire Task",
      description: "D",
      creator: "C",
      role: "R",
    });
  });

  it("create --flow passes through and the per-flow status prints; absent flow stays out of the call", async () => {
    vi.mocked(hubCreate).mockResolvedValue({ task_id: "direct-task", status: "implementing", version: 0 });

    const code = await main(["create", "--title", "Wire Direct", "--description", "D", "--creator", "C", "--role", "R", "--flow", "direct"]);

    expect(code).toBe(0);
    expect(io.out()).toBe('{"task_id":"direct-task","status":"implementing","version":0}\n');
    expect(vi.mocked(hubCreate)).toHaveBeenCalledWith("http://127.0.0.1:3001", {
      title: "Wire Direct",
      description: "D",
      creator: "C",
      role: "R",
      flow: "direct",
    });

    io.restore();
    const io2 = captureIo();
    try {
      vi.mocked(hubCreate).mockResolvedValue({ task_id: "plain-task", status: "designing", version: 0 });
      const plain = await main(["create", "--title", "Plain", "--description", "D", "--creator", "C", "--role", "R"]);
      expect(plain).toBe(0);
      expect(vi.mocked(hubCreate)).toHaveBeenLastCalledWith("http://127.0.0.1:3001", {
        title: "Plain",
        description: "D",
        creator: "C",
        role: "R",
      });
    } finally {
      io2.restore();
    }
  });

  it("publish --payload-file uses the WHOLE file as payload.body (--summary stays separate)", async () => {
    vi.mocked(hubPublish).mockResolvedValue({ task_id: "t1", version: 2, status: "implementing", needs_attention: false });
    const payloadFile = path.join(os.tmpdir(), `tut-cli-payload-${process.pid}.md`);
    writeFileSync(payloadFile, "# body line one\nbody line two\n", "utf8");

    try {
      const code = await main([
        "publish", "t1", "--role", "executor", "--content-type", "code_changes", "--summary", "done",
        "--payload-file", payloadFile, "--commits", "a1b2c3d", "--expected-version", "1",
      ]);

      expect(code).toBe(0);
      expect(vi.mocked(hubPublish)).toHaveBeenCalledWith("http://127.0.0.1:3001", {
        task_id: "t1",
        role: "executor",
        content_type: "code_changes",
        payload: {
          summary: "done",
          body: "# body line one\nbody line two\n",
          commits: ["a1b2c3d"],
        },
        expected_version: 1,
      });
      expect(io.out()).toContain('"version":2');
    } finally {
      rmSync(payloadFile, { force: true });
    }
  });

  it("publish with an unreadable --payload-file exits 1 without calling the hub", async () => {
    const code = await main([
      "publish", "t1", "--role", "r", "--content-type", "note", "--summary", "s",
      "--payload-file", "/nonexistent/nope.md",
    ]);

    expect(code).toBe(1);
    expect(io.err()).toContain("--payload-file");
    expect(vi.mocked(hubPublish)).not.toHaveBeenCalled();
  });

  it("publish parses --exit-conditions-file into payload.exit_conditions verbatim", async () => {
    vi.mocked(hubPublish).mockResolvedValue({ task_id: "t1", version: 2, status: "reviewing", needs_attention: false });
    const file = path.join(os.tmpdir(), `tut-cli-exit-${process.pid}.json`);
    writeFileSync(file, JSON.stringify([{ id: 1, verdict: "满足", evidence: "e", extra: 1 }]), "utf8");
    try {
      const code = await main([
        "publish", "t1", "--role", "reviewer", "--content-type", "review", "--summary", "s", "--body", "b",
        "--exit-conditions-file", file, "--verdict", "fail_code",
      ]);
      expect(code).toBe(0);
      expect(vi.mocked(hubPublish)).toHaveBeenCalledWith("http://127.0.0.1:3001", expect.objectContaining({
        payload: expect.objectContaining({ exit_conditions: [{ id: 1, verdict: "满足", evidence: "e", extra: 1 }] }),
      }));
    } finally {
      rmSync(file, { force: true });
    }
  });

  it("publish without --exit-conditions-file never creates the payload key", async () => {
    vi.mocked(hubPublish).mockResolvedValue({ task_id: "t1", version: 2, status: "implementing", needs_attention: false });
    await main(["publish", "t1", "--role", "executor", "--content-type", "code_changes", "--summary", "s", "--body", "b"]);
    const payload = vi.mocked(hubPublish).mock.calls[0]![1]!.payload as Record<string, unknown>;
    expect(Object.hasOwn(payload, "exit_conditions")).toBe(false);
  });

  it("publish with an unreadable --exit-conditions-file exits 1 before any request", async () => {
    const code = await main([
      "publish", "t1", "--role", "reviewer", "--content-type", "review", "--summary", "s", "--body", "b",
      "--exit-conditions-file", "/nonexistent/nope.json",
    ]);
    expect(code).toBe(1);
    expect(io.err()).toContain("--exit-conditions-file");
    expect(vi.mocked(hubPublish)).not.toHaveBeenCalled();
  });

  it("publish with a JSON-syntax-error --exit-conditions-file exits 1 before any request", async () => {
    const file = path.join(os.tmpdir(), `tut-cli-exit-bad-${process.pid}.json`);
    writeFileSync(file, "{not json", "utf8");
    try {
      const code = await main([
        "publish", "t1", "--role", "reviewer", "--content-type", "review", "--summary", "s", "--body", "b",
        "--exit-conditions-file", file,
      ]);
      expect(code).toBe(1);
      expect(io.err()).toContain("--exit-conditions-file");
      expect(vi.mocked(hubPublish)).not.toHaveBeenCalled();
    } finally {
      rmSync(file, { force: true });
    }
  });

  it("publish submits legal-JSON wrong shapes verbatim (diagnosed read-side, not here)", async () => {
    vi.mocked(hubPublish).mockResolvedValue({ task_id: "t1", version: 2, status: "reviewing", needs_attention: true });
    const file = path.join(os.tmpdir(), `tut-cli-exit-raw-${process.pid}.json`);
    writeFileSync(file, "\"just a string\"", "utf8");
    try {
      const code = await main([
        "publish", "t1", "--role", "reviewer", "--content-type", "review", "--summary", "s", "--body", "b",
        "--exit-conditions-file", file,
      ]);
      expect(code).toBe(0);
      expect(vi.mocked(hubPublish)).toHaveBeenCalledWith("http://127.0.0.1:3001", expect.objectContaining({
        payload: expect.objectContaining({ exit_conditions: "just a string" }),
      }));
    } finally {
      rmSync(file, { force: true });
    }
  });

  it("HubError exits 1 with the code as the FIRST stderr line", async () => {
    vi.mocked(hubRead).mockRejectedValue(new HubError("TASK_NOT_FOUND", "task not found: t1"));

    const code = await main(["read", "t1"]);

    expect(code).toBe(1);
    expect(io.err().split("\n")[0]).toBe("TASK_NOT_FOUND: task not found: t1");
  });

  it("read renders a human table by default (summary first line only)", async () => {
    vi.mocked(hubRead).mockResolvedValue({
      task_id: "t1",
      title: "Render Task",
      status: "implementing",
      versions: [
        {
          version: 1,
          task_id: "t1",
          role: "architect",
          content_type: "design",
          timestamp: "2026-08-15T00:00:00.000Z",
          payload: { summary: "first summary line\nsecond summary line", body: "b" },
        },
      ],
    });

    const code = await main(["read", "t1"]);

    expect(code).toBe(0);
    const out = io.out();
    expect(out).toContain("task:    t1");
    expect(out).toContain("title:   Render Task");
    expect(out).toContain("status:  implementing");
    expect(out).toContain("version");
    expect(out).toContain("design");
    expect(out).toContain("architect");
    expect(out).toContain("first summary line");
    expect(out).not.toContain("second summary line");
  });

  it("read renders the description line (first line of the requirement text)", async () => {
    vi.mocked(hubRead).mockResolvedValue({
      task_id: "t1",
      title: "Solo Task",
      description: "Fix the off-by-one\nin the pagination helper.",
      status: "pending_approval",
      versions: [],
    });

    const code = await main(["read", "t1"]);

    expect(code).toBe(0);
    const out = io.out();
    expect(out).toContain("desc:    Fix the off-by-one");
    expect(out).not.toContain("in the pagination helper."); // first line only; --json shows it verbatim
  });

  it("read --json prints the raw result as JSON", async () => {
    const { FOLD_MACHINE, publicationOptions } = await import("../../../src/hub/publication-protocol.js");
    const result = { task_id: "t1", title: "T", status: "designing", versions: [], publication_options: publicationOptions(FOLD_MACHINE, { status: "designing" }) };
    vi.mocked(hubRead).mockResolvedValue(result);

    const code = await main(["read", "t1", "--json"]);

    expect(code).toBe(0);
    expect(JSON.parse(io.out())).toEqual(result);
  });

  it("list renders a human table (project scope marked, att flag) and --json prints raw", async () => {
    vi.mocked(hubList).mockResolvedValue({
      tasks: [
        { task_id: "t1", title: "Task One", updated_at: "x", status: "implementing", waiting_for: "agent:executor", needs_attention: false },
        { task_id: "t2", title: "Task Two", updated_at: "x", status: "reviewing", waiting_for: "human", needs_attention: true },
        { task_id: "project", title: "project", updated_at: "x", scope: "project" },
      ],
    });

    const human = await main(["list"]);
    expect(human).toBe(0);
    const out = io.out();
    expect(out).toContain("task_id");
    expect(out).toContain("waiting_for");
    expect(out).toContain("t1");
    expect(out).toContain("agent:executor");
    expect(out).toContain("Task One");
    expect(out).toContain("yes"); // needs_attention marker
    expect(out).toContain("project");

    io.restore();
    const io2 = captureIo();
    try {
      const json = await main(["list", "--json"]);
      expect(json).toBe(0);
      expect(JSON.parse(io2.out()).tasks).toHaveLength(3);
    } finally {
      io2.restore();
    }
  });

  it("list renders an explicit empty state", async () => {
    vi.mocked(hubList).mockResolvedValue({ tasks: [] });

    const code = await main(["list", "--status", "closed"]);

    expect(code).toBe(0);
    expect(io.out()).toBe("no tasks\n");
  });

  it.each([false, true])('status --tasks and list preserve output, filtering and errors (json=%s)', async json => {
    const result = { tasks: [{ task_id: 'project', title: 'project', updated_at: 'x', scope: 'project' as const }] };
    const invoke = async (argv: string[]) => {
      io.restore(); io = captureIo();
      const code = await main(argv);
      return { code, out: io.out(), err: io.err() };
    };
    const flags = ['--status=closed', '--url=http://hub.test', ...(json ? ['--json'] : [])];
    vi.mocked(hubList).mockResolvedValue(result);
    expect(await invoke(['status', '--tasks', ...flags])).toEqual(await invoke(['list', ...flags]));
    expect(hubList).toHaveBeenLastCalledWith('http://hub.test', 'closed');
    vi.mocked(hubList).mockRejectedValue(new HubError('HUB_DOWN', 'unavailable'));
    expect(await invoke(['status', '--tasks', ...flags])).toEqual(await invoke(['list', ...flags]));
  });

  // Shared fixture for the status view: two attention tasks (newest first),
  // then normal tasks by updated_at desc with a task_id tiebreak, a closed
  // task in the mix, and a project-scope entry that must never appear.
  const STATUS_FIXTURE = {
    tasks: [
      { task_id: "att-old", title: "Older Anomaly", updated_at: "2026-08-16T12:00:00.000Z", status: "designing", waiting_for: "human", needs_attention: true },
      { task_id: "att-new", title: "Newer Anomaly", updated_at: "2026-08-16T13:00:00.000Z", status: "reviewing", waiting_for: "human", needs_attention: true },
      { task_id: "normal-stale", title: "Quiet Task", updated_at: "2026-08-15T08:00:00.000Z", status: "implementing", waiting_for: "agent:executor", needs_attention: false },
      { task_id: "tie-b", title: "Tie B", updated_at: "2026-08-16T09:00:00.000Z", status: "approved", waiting_for: "human", needs_attention: false },
      { task_id: "tie-a", title: "Tie A (closed)", updated_at: "2026-08-16T09:00:00.000Z", status: "closed", waiting_for: "none", needs_attention: false },
      { task_id: "normal-fresh", title: "Fresh Task", updated_at: "2026-08-16T13:30:00.000Z", status: "implementing", waiting_for: "agent:executor", needs_attention: false },
      { task_id: "project", title: "project", updated_at: "2026-08-16T23:00:00.000Z", scope: "project" as const },
    ].map(entry=>entry.scope==='project'?entry:frozenTask(entry)),
  };
  const STATUS_ORDER = ["att-new", "att-old", "normal-fresh", "tie-a", "tie-b", "normal-stale"];

  it("status renders summary counts + table with attention first, updated_at desc, task_id tiebreak", async () => {
    vi.mocked(hubList).mockResolvedValue(STATUS_FIXTURE);

    const code = await main(["status"]);

    expect(code).toBe(0);
    const out = io.out();
    // Summary: totals exclude the project scope entry.
    expect(out).toContain("6 tasks, 2 needs attention, 1 closed");
    // Column headers and per-task fields.
    for (const header of ["att", "task_id", "status", "waiting_for", "updated_at", "title"]) {
      expect(out).toContain(header);
    }
    expect(out).toContain("2026-08-16T13:30:00.000Z");
    expect(out).toContain("Fresh Task");
    expect(out).toContain("agent:executor");
    // Fixed row order: attention first (newest first), then updated_at desc,
    // task_id ascending as the stable tiebreak (tie-a < tie-b).
    const rowOrder = STATUS_ORDER.map((id) => out.indexOf(id));
    expect(rowOrder).toEqual([...rowOrder].sort((a, b) => a - b));
    for (const i of [1, 2, 3, 4, 5]) {
      expect(rowOrder[i]).toBeGreaterThan(rowOrder[i - 1]!);
    }
    // Anomaly marker only on the attention rows.
    expect(out).toContain("!!");
    expect(out.split("!!").length - 1).toBe(2);
    // project scope never renders.
    expect(out).not.toContain("23:00:00");
  });

  it("status --json prints the same filtered/sorted snapshot with entries passed through verbatim", async () => {
    vi.mocked(hubList).mockResolvedValue(STATUS_FIXTURE);

    const code = await main(["status", "--json"]);

    expect(code).toBe(0);
    const parsed = JSON.parse(io.out()) as { tasks: Array<Record<string, unknown>> };
    expect(parsed.tasks.map((t) => t.task_id)).toEqual(STATUS_ORDER);
    // Verbatim passthrough: each entry equals its fixture object, no added or
    // derived fields (no warnings, no recomputed status).
    const byId = new Map(STATUS_FIXTURE.tasks.map((t) => [t.task_id, t]));
    for (const entry of parsed.tasks) {
      expect(entry).toEqual(byId.get(entry.task_id as string));
    }
  });

  it("status on an empty hub and on a project-only hub both render 'no tasks' with exit 0", async () => {
    vi.mocked(hubList).mockResolvedValueOnce({ tasks: [] });
    let code = await main(["status"]);
    expect(code).toBe(0);
    expect(io.out()).toBe("no tasks\n");

    io.restore();
    const io2 = captureIo();
    try {
      vi.mocked(hubList).mockResolvedValueOnce({ tasks: [{ task_id: "project", title: "project", updated_at: "x", scope: "project" }] });
      code = await main(["status"]);
      expect(code).toBe(0);
      expect(io2.out()).toBe("no tasks\n");
    } finally {
      io2.restore();
    }
  });

  it("status HubError exits 1 with the code line; an unreachable hub prints the unified HUB_UNREACHABLE line", async () => {
    vi.mocked(hubList).mockRejectedValueOnce(new HubError("HUB_DOWN", "boom"));
    let code = await main(["status"]);
    expect(code).toBe(1);
    expect(io.err().split("\n")[0]).toBe("HUB_DOWN: boom");

    io.restore();
    const io2 = captureIo();
    try {
      vi.mocked(hubList).mockRejectedValueOnce(new Error("fetch failed"));
      code = await main(["status", "--json"]);
      expect(code).toBe(1);
      // One flavor everywhere — code-first line pointing at tut serve.
      expect(io2.err().split("\n")[0]).toBe(
        "HUB_UNREACHABLE: cannot reach the Hub at http://127.0.0.1:3001 (fetch failed) — start it with: tut serve",
      );
    } finally {
      io2.restore();
    }
  });

  it("decide passes decision/by/reason through and prints the result", async () => {
    vi.mocked(hubDecide).mockResolvedValue({ task_id: "t1", status: "approved" });

    const code = await main(["decide", "t1", "--decision", "approve", "--by", "alice", "--reason", "ship it"]);

    expect(code).toBe(0);
    expect(io.out()).toBe('{"task_id":"t1","status":"approved"}\n');
    expect(vi.mocked(hubDecide)).toHaveBeenCalledWith("http://127.0.0.1:3001", {
      task_id: "t1",
      decision: "approve",
      by: "alice",
      reason: "ship it",
    });
  });

  it("ack publishes the fixed human ack note (default body) and prints compact JSON", async () => {
    vi.mocked(hubPublish).mockResolvedValue({ task_id: "t1", version: 3, status: "reviewing", needs_attention: false });

    const code = await main(["ack", "t1"]);

    expect(code).toBe(0);
    expect(io.out()).toBe('{"task_id":"t1","version":3,"status":"reviewing","needs_attention":false}\n');
    expect(vi.mocked(hubPublish)).toHaveBeenCalledWith("http://127.0.0.1:3001", {
      task_id: "t1",
      role: "human",
      content_type: "note",
      payload: {
        summary: "ack: anomalies handled",
        body: "Anomalies reviewed and handled; derived needs_attention clears on the next state pass.",
        ack: true,
      },
    });
  });

  it("ack --note becomes the body and its first line the summary (long lines clamp)", async () => {
    vi.mocked(hubPublish).mockResolvedValue({ task_id: "t1", version: 2, needs_attention: false });
    const long = "x".repeat(80);

    await main(["ack", "t1", "--note=first line is the summary\nsecond line is context"]);
    expect(vi.mocked(hubPublish)).toHaveBeenLastCalledWith("http://127.0.0.1:3001", {
      task_id: "t1",
      role: "human",
      content_type: "note",
      payload: {
        summary: "first line is the summary",
        body: "first line is the summary\nsecond line is context",
        ack: true,
      },
    });

    await main(["ack", "t1", "--note", long]);
    expect(vi.mocked(hubPublish)).toHaveBeenLastCalledWith("http://127.0.0.1:3001", {
      task_id: "t1",
      role: "human",
      content_type: "note",
      payload: { summary: `${"x".repeat(72)}…`, body: long, ack: true },
    });
  });

  it("ack HubError exits 1 with the code as the FIRST stderr line", async () => {
    vi.mocked(hubPublish).mockRejectedValue(new HubError("TASK_NOT_FOUND", "task not found: ghost"));

    const code = await main(["ack", "ghost"]);

    expect(code).toBe(1);
    expect(io.err().split("\n")[0]).toBe("TASK_NOT_FOUND: task not found: ghost");
  });

  it("ack against an unreachable hub exits 1 with the unified HUB_UNREACHABLE diagnosis", async () => {
    vi.mocked(hubPublish).mockRejectedValue(new Error("fetch failed"));

    const code = await main(["ack", "t1"]);

    expect(code).toBe(1);
    expect(io.err().split("\n")[0]).toBe(
      "HUB_UNREACHABLE: cannot reach the Hub at http://127.0.0.1:3001 (fetch failed) — start it with: tut serve",
    );
  });
});

describe("mode / start-next handlers (real hub)", () => {
  let tmp: string;
  let root: string;
  let running: RunningServer;
  let baseUrl: string;
  let io: ReturnType<typeof captureIo>;

  beforeEach(async () => {
    vi.mocked(hubRead).mockReset();
    vi.mocked(hubPublish).mockReset();
    tmp = mkdtempSync(path.join(os.tmpdir(), "tut-cli-"));
    root = path.join(tmp, ".context-hub");
    running = await startServer({ root, port: 0 });
    baseUrl = running.url;
    io = captureIo();
    vi.stubEnv("TUT_HUB_ROOT",tmp);
    vi.mocked(hubRead).mockImplementation(async (_url,id)=>new Store(root).readTask(id));
  });

  afterEach(async () => {
    io.restore();
    vi.unstubAllEnvs();
    await running.close().catch(() => undefined);
    rmSync(tmp, { recursive: true, force: true });
  });

  it("mode switches flow_mode via POST /mode, prints the echo, /state reflects it", async () => {
    const code = await main(["mode", "auto", "--url", baseUrl]);

    expect(code).toBe(0);
    expect(io.out()).toContain('"flow_mode":"auto"');
    const state = (await (await fetch(`${baseUrl}/state`)).json()) as { flow_mode: string };
    expect(state.flow_mode).toBe("auto");
  });

  it('mode remains the online compatibility alias of config set flow_mode', async () => {
    expect(await main(['config', 'set', 'flow_mode', 'auto', '--root', root])).toBe(0);
    expect(((await (await fetch(`${baseUrl}/state`)).json()) as { flow_mode: string }).flow_mode).toBe('auto');
    expect(await main(['mode', 'manual', '--url', baseUrl])).toBe(0);
    expect(io.out()).toContain('{"flow_mode":"manual"}\n');
    expect(((await (await fetch(`${baseUrl}/state`)).json()) as { flow_mode: string }).flow_mode).toBe('manual');
    expect(await main(['config', 'get', 'flow_mode', '--root', root])).toBe(0);
    expect(io.out()).toMatch(/manual\n$/);
  });

  it("mode against an unreachable hub exits 1 with the unified HUB_UNREACHABLE line", async () => {
    const code = await main(["mode", "auto", "--url", "http://127.0.0.1:9"]);

    expect(code).toBe(1);
    const first = io.err().split("\n")[0] ?? "";
    expect(first.startsWith("HUB_UNREACHABLE: cannot reach the Hub at http://127.0.0.1:9 (")).toBe(true);
    expect(first.endsWith("— start it with: tut serve")).toBe(true);
  });

  it("start-next extracts the role from waiting_for and runs launch.sh (TUT_DRY_RUN passthrough)", async () => {
    const store = new Store(root);
    const created = await store.createTask({ title: "Start Next Task", description: "d", creator: "t", role: "architect" });
    await store.append(created.task_id, { role: "architect", content_type: "design", payload: { summary: "s", body: "b" } });
    // now implementing → waiting_for agent:executor

    vi.mocked(hubPublish).mockResolvedValue({ task_id: created.task_id, version: 1, status: "implementing", needs_attention: false });

    const prev = process.env.TUT_DRY_RUN;
    process.env.TUT_DRY_RUN = "1";
    let code: number;
    try {
      code = await withCleanChain(() => main(["start-next", created.task_id, "--url", baseUrl]));
    } finally {
      if (prev === undefined) delete process.env.TUT_DRY_RUN;
      else process.env.TUT_DRY_RUN = prev;
    }

    expect(code).toBe(0);
    const out = io.out();
    expect(out).toContain("DRY-RUN"); // launch.sh honored the passthrough env
    expect(out).toContain("(agent 'pi', label"); // DEFAULT_ROLES: executor → pi (chain L3)
    expect(out).toContain(created.task_id);
    expect(out).toContain(`launch attempt completed; delivery confirmation is not implied (executor for ${created.task_id}`);
  });

  it("start-next blocks a duplicate launch before appending or spawning", async () => {

    const store = new Store(root);
    const created = await store.createTask({ title: "Duplicate Task", description: "d", creator: "t", role: "architect" });
    await store.append(created.task_id, { role: "architect", content_type: "design", payload: { summary: "s", body: "b" } });
    await store.append(created.task_id, { role: "human", content_type: "note", payload: { summary: "operator marker", body: "operator marker", launch: { role: "executor", base_version: 1, via: "start-next" } } });

    const code = await main(["start-next", created.task_id, "--url", baseUrl]);

    expect(code).toBe(1);
    expect(io.err().split("\n")[0]).toContain("tut: ALREADY_LAUNCHED: executor launched at v2");
    expect(io.err()).toContain("inspect this round and outstanding control calls before considering --force");
    expect(vi.mocked(hubPublish)).not.toHaveBeenCalled();
    expect(io.out()).not.toContain("DRY-RUN");
  });

  it("start-next --force appends a fresh marker and launches despite a duplicate", async () => {

    vi.mocked(hubPublish).mockResolvedValue({ task_id: "force-task", version: 3, status: "implementing", needs_attention: false });
    const store = new Store(root);
    const created = await store.createTask({ title: "Force Task", description: "d", creator: "t", role: "architect" });
    await store.append(created.task_id, { role: "architect", content_type: "design", payload: { summary: "s", body: "b" } });
    await store.append(created.task_id, { role: "human", content_type: "note", payload: { summary: "operator note", body: "operator note" } });

    const prev = process.env.TUT_DRY_RUN;
    process.env.TUT_DRY_RUN = "1";
    try {
      const code = await withCleanChain(() => main(["start-next", created.task_id, "--url", baseUrl, "--force"]));
      expect(code, io.err()).toBe(0);
    } finally {
      if (prev === undefined) delete process.env.TUT_DRY_RUN;
      else process.env.TUT_DRY_RUN = prev;
    }

    expect(vi.mocked(hubPublish)).toHaveBeenCalledWith(baseUrl, {
      task_id: created.task_id,
      role: "human",
      content_type: "note",
      payload: expect.objectContaining({
        launch: expect.objectContaining({ role: "executor", base_version: 2, via: "start-next", protocol_version: 2 }),
      }),
      expected_version: 2,
    });
    expect(io.out()).toContain("DRY-RUN");
  });

  it("start-next does not spawn when the launch marker append loses the version race", async () => {

    vi.mocked(hubPublish).mockRejectedValue(new HubError("VERSION_CONFLICT", "expected_version 1 does not match current version 2"));
    const store = new Store(root);
    const created = await store.createTask({ title: "Race Task", description: "d", creator: "t", role: "architect" });
    await store.append(created.task_id, { role: "architect", content_type: "design", payload: { summary: "s", body: "b" } });

    // Deterministic routing for the launch pre-check: clean chain (no L1,
    // no L2) so executor resolves through DEFAULT_ROLES (pi, on PATH)
    // regardless of the repo's live config or the machine's user-level one.
    // Herdr is stubbed with the anchor panes so the version race — not the
    // ambient herdr server state (a foreign project's server must not
    // change this test's outcome) — decides the flow.
    const prevCwd = process.cwd();
    const prevUserDir = process.env.TUT_USER_CONFIG_DIR;
    const prevHerdr = process.env.TUT_HERDR_EXECUTABLE;
    const prevPath = process.env.PATH;
    const prevPanes = process.env.TUT_HERDR_PANES;
    const chainTmp = mkdtempSync(path.join(os.tmpdir(), "tut-cli-race-"));
    process.chdir(chainTmp);
    // tui-side pin of the start-next launch_mode switch (headless side: test/lanes/detached/start-next-headless.test.ts).
    mkdirSync(path.join(chainTmp, ".context-hub"), { recursive: true });
    writeFileSync(path.join(chainTmp, ".context-hub", "config.json"), '{"flow_mode":"manual","launch_mode":"tui"}\n', "utf8");
    process.env.TUT_USER_CONFIG_DIR = path.join(chainTmp, "user-config");
    process.env.PATH = [path.resolve(import.meta.dirname, "../../bin"), prevPath].join(path.delimiter);
    process.env.TUT_HERDR_EXECUTABLE = fixtureExecutable(path.resolve(import.meta.dirname, "../../bin/herdr"));
    process.env.TUT_HERDR_PANES = JSON.stringify([
      { pane_id: "FIX:hub", label: "tut-hub", workspace_id: "wX", cwd: "/repo", agent_status: "idle" },
      { pane_id: "FIX:notify", label: "tut-notify", workspace_id: "wX", cwd: "/repo", agent_status: "idle" },
    ]);
    let code: number;
    try {
      code = await main(["start-next", created.task_id, "--url", baseUrl]);
    } finally {
      process.chdir(prevCwd);
      if (prevUserDir === undefined) delete process.env.TUT_USER_CONFIG_DIR;
      else process.env.TUT_USER_CONFIG_DIR = prevUserDir;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevHerdr === undefined) delete process.env.TUT_HERDR_EXECUTABLE;
      else process.env.TUT_HERDR_EXECUTABLE = prevHerdr;
      if (prevPanes === undefined) delete process.env.TUT_HERDR_PANES;
      else process.env.TUT_HERDR_PANES = prevPanes;
      await rm(chainTmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    }

    expect(code).toBe(1);
    expect(io.err().split("\n")[0]).toBe("VERSION_CONFLICT: expected_version 1 does not match current version 2");
    expect(io.out()).not.toContain("DRY-RUN");
  });

  it("start-next on a task waiting for a human exits 1 explaining there is nothing to start", async () => {
    const store = new Store(root);
    const created = await store.createTask({ title: "Human Gate", description: "d", creator: "t", role: "architect" });
    await store.append(created.task_id, { role: "architect", content_type: "design", payload: { summary: "s", body: "b" } });
    await store.append(created.task_id, { role: "executor", content_type: "code_changes", payload: { summary: "s", body: "b" } });
    await store.append(created.task_id, { role: "reviewer", content_type: "review", payload: { summary: "s", body: "b", verdict: "pass" } });
    // now pending_approval → waiting_for human

    const code = await main(["start-next", created.task_id, "--url", baseUrl]);

    expect(code).toBe(1);
    expect(io.err()).toContain("waiting for \"human\"");
    expect(io.err()).toContain("nothing to start");
  });

  it("start-next on a task absent from /state exits 1 with TASK_NOT_FOUND as the first stderr line", async () => {
    const code = await main(["start-next", "ghost-task", "--url", baseUrl]);

    expect(code).toBe(1);
    expect(io.err().split("\n")[0]).toBe("tut: TASK_NOT_FOUND: no task ghost-task in /state");
  });
});

// The up notify probe treats ONLY a 405 carrying
// the notifier's real feature (Allow header naming POST) as "notifier
// present". Verified live against the REAL notifier event server here — the
// discriminating feature is what notifier.ts actually sends, not a stub's say-so.
describe("up notify probe tighten (405 + Allow: POST)", () => {
  it("real notifier event server: GET /agent-event → 405 with Allow: POST, and the probe says healthy", async () => {
    const notifier = new Notifier({ url: "http://127.0.0.1:1", interval: 60, eventPort: 3291, stallTimeoutMin: 30 });
    await notifier.startEventServer(); // event listener only — no polling loop
    try {
      const res = await fetch("http://127.0.0.1:3291/agent-event", { headers: { Host: "127.0.0.1:3291" } });
      expect(res.status).toBe(405);
      expect((res.headers.get("allow") ?? "").toUpperCase()).toContain("POST");
      expect(await notifyHealthy("http://127.0.0.1:3291/agent-event")).toBe(true);
    } finally {
      await notifier.close();
    }
  });

  it("bare 405 without the Allow feature counts as down — an unrelated service no longer masks provisioning", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("method not allowed");
    });
    await new Promise<void>((resolve) => server.listen(3292, "127.0.0.1", resolve));
    try {
      const res = await fetch("http://127.0.0.1:3292/agent-event");
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBeNull(); // no Allow header at all
      expect(await notifyHealthy("http://127.0.0.1:3292/agent-event")).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("405 with an Allow header that does NOT include POST still counts as down", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(405, { Allow: "GET, HEAD", "Content-Type": "text/plain" });
      res.end("method not allowed");
    });
    await new Promise<void>((resolve) => server.listen(3292, "127.0.0.1", resolve));
    try {
      expect(await notifyHealthy("http://127.0.0.1:3292/agent-event")).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("a refused port counts as down (probe never throws)", async () => {
    expect(await notifyHealthy("http://127.0.0.1:9/agent-event")).toBe(false);
  });
});

// --- --url override (context + approval commands) -----------------------------------
// Additive revision: every hub-client command accepts --url (Hub BASE url,
// default http://127.0.0.1:3001). The parsed field is OPTIONAL — the default
// is applied in the handler, so the earlier parse assertions above stay
// byte-identical (the zero-migration guarantee this way has direct evidence).

describe("--url parse (both flag forms; absent → undefined, default in handler)", () => {
  it("create/list/status/decide/ack parse --url value and --url=value", () => {
    expect(
      parseArgs(["create", "--title", "T", "--description", "D", "--creator", "C", "--role", "R", "--url", "http://127.0.0.1:9"]),
    ).toEqual({ command: "create", title: "T", description: "D", creator: "C", role: "R", url: "http://127.0.0.1:9" });
    expect(parseArgs(["list", "--url=http://x:1"])).toEqual({ command: "list", json: false, url: "http://x:1" });
    expect((parseArgs(["status", "--url", "http://x:1", "--json"]) as { url?: string }).url).toBe("http://x:1");
    expect((parseArgs(["decide", "t1", "--decision", "approve", "--by", "i", "--url=http://x:1"]) as { url?: string }).url).toBe("http://x:1");
    expect((parseArgs(["ack", "t1", "--url", "http://x:1"]) as { url?: string }).url).toBe("http://x:1");
  });

  it("publish/read/up parse --url alongside their other flags", () => {
    const pub = parseArgs([
      "publish", "t1", "--role", "r", "--content-type", "note", "--summary", "s", "--body", "b", "--url", "http://x:1",
    ]);
    expect(pub.command).toBe("publish");
    expect((pub as { url?: string }).url).toBe("http://x:1");
    expect(parseArgs(["read", "t1", "--since-version", "2", "--url=http://x:1"])).toEqual({
      command: "read",
      task_id: "t1",
      sinceVersion: 2,
      json: false,
      url: "http://x:1",
    });
    expect(parseArgs(["up", "--url", "http://127.0.0.1:9", "--dry-run"])).toEqual({
      command: "up",
      dryRun: true,
      url: "http://127.0.0.1:9",
    });
  });

  it("absent --url stays undefined in the parsed shape (handler applies the default)", () => {
    expect(parseArgs(["create", "--title", "T", "--description", "D", "--creator", "C", "--role", "R"])).toEqual({
      command: "create",
      title: "T",
      description: "D",
      creator: "C",
      role: "R",
    });
    expect(parseArgs(["list"])).toEqual({ command: "list", json: false });
    expect(parseArgs(["status"])).toEqual({ command: "status", json: false });
    expect(parseArgs(["up"])).toEqual({ command: "up", dryRun: false });
  });

  it("up accepts --root; down parses with and without --root", () => {
    expect(parseArgs(["up", "--root", "/tmp/rig-b"])).toEqual({ command: "up", dryRun: false, root: "/tmp/rig-b" });
    expect(parseArgs(["up", "--root=/x", "--url", "http://127.0.0.1:3005"])).toEqual({
      command: "up",
      dryRun: false,
      root: "/x",
      url: "http://127.0.0.1:3005",
    });
    expect(parseArgs(["down"])).toEqual({ command: "down" });
    expect(parseArgs(["down", "--root", "/tmp/rig-b"])).toEqual({ command: "down", root: "/tmp/rig-b" });
    expect(parseArgs(["down", "extra"])).toEqual({ command: "usage", error: "unexpected argument: extra" });
    expect(parseArgs(["down", "--url", "http://127.0.0.1:3001"])).toEqual({ command: "usage", error: "unknown argument: --url" });
  });
});

describe("--url handler wiring (hub-client mocked, one command per call)", () => {
  let io: ReturnType<typeof captureIo>;

  beforeEach(() => {
    for (const fn of [hubCreate, hubPublish, hubRead, hubList, hubDecide]) {
      vi.mocked(fn).mockReset();
    }
    io = captureIo();
  });

  afterEach(() => {
    io.restore();
  });

  it("create/publish/read/list/status/decide/ack all forward --url to their hub-client call", async () => {
    const override = "http://127.0.0.1:3009";
    vi.mocked(hubCreate).mockResolvedValue({ task_id: "u1", status: "designing", version: 0 });
    vi.mocked(hubPublish).mockResolvedValue({ task_id: "u1", version: 2, status: "implementing", needs_attention: false });
    vi.mocked(hubRead).mockResolvedValue({ task_id: "u1", title: "U", versions: [] });
    vi.mocked(hubList).mockResolvedValue({ tasks: [] });
    vi.mocked(hubDecide).mockResolvedValue({ task_id: "u1", status: "approved" });

    await main(["create", "--title", "U", "--description", "D", "--creator", "C", "--role", "R", "--url", override]);
    expect(vi.mocked(hubCreate)).toHaveBeenCalledWith(override, expect.anything());

    await main(["publish", "u1", "--role", "executor", "--content-type", "note", "--summary", "s", "--body", "b", "--url", override]);
    expect(vi.mocked(hubPublish)).toHaveBeenCalledWith(override, expect.anything());

    await main(["read", "u1", "--url", override]);
    expect(vi.mocked(hubRead)).toHaveBeenCalledWith(override, "u1", undefined);

    await main(["list", "--url", override]);
    expect(vi.mocked(hubList)).toHaveBeenCalledWith(override, undefined);

    await main(["status", "--url", override]);
    expect(vi.mocked(hubList)).toHaveBeenLastCalledWith(override);

    await main(["decide", "u1", "--decision", "approve", "--by", "alice", "--url", override]);
    expect(vi.mocked(hubDecide)).toHaveBeenCalledWith(override, expect.anything());

    await main(["ack", "u1", "--url", override]);
    expect(vi.mocked(hubPublish)).toHaveBeenLastCalledWith(override, expect.anything());
  });
});

// --- --cast parse + create wiring ----------------------------------------------------

describe("tut create --cast (parse + hubCreate wiring)", () => {
  it("parses comma-separated role=agent pairs, both flag forms", () => {
    expect(
      parseArgs(["create", "--title", "T", "--description", "D", "--creator", "C", "--role", "R", "--cast", "executor=pi,reviewer=codex"]),
    ).toEqual({ command: "create", title: "T", description: "D", creator: "C", role: "R", cast: { executor: "pi", reviewer: "codex" } });
    expect(
      (parseArgs(["create", "--title", "T", "--description", "D", "--creator", "C", "--role", "R", "--cast=architect=codex"]) as { cast?: unknown }).cast,
    ).toEqual({ architect: "codex" });
  });

  it("rejects unknown roles, malformed pairs, and empty agents", () => {
    const base = ["create", "--title", "T", "--description", "D", "--creator", "C", "--role", "R"] as const;
    expect(parseArgs([...base, "--cast", "boss=x"]).command).toBe("usage");
    expect(parseArgs([...base, "--cast", "executorpi"]).command).toBe("usage");
    expect(parseArgs([...base, "--cast", "executor="]).command).toBe("usage");
  });

  it("runCreate forwards cast to hubCreate (absent cast stays off the wire)", async () => {
    vi.mocked(hubCreate).mockResolvedValue({ task_id: "c1", status: "designing", version: 0 });
    const io = captureIo();
    try {
      await main(["create", "--title", "Cast", "--description", "D", "--creator", "C", "--role", "R", "--cast", "executor=pi"]);
      expect(vi.mocked(hubCreate)).toHaveBeenCalledWith("http://127.0.0.1:3001", {
        title: "Cast",
        description: "D",
        creator: "C",
        role: "R",
        cast: { executor: "pi" },
      });

      vi.mocked(hubCreate).mockClear();
      await main(["create", "--title", "Plain", "--description", "D", "--creator", "C", "--role", "R"]);
      expect(vi.mocked(hubCreate)).toHaveBeenCalledWith("http://127.0.0.1:3001", {
        title: "Plain",
        description: "D",
        creator: "C",
        role: "R",
      });
    } finally {
      io.restore();
    }
  });
});

describe("tut create --checkout (parse + hubCreate wiring)", () => {
  const base = ["create", "--title", "T", "--description", "D", "--creator", "C", "--role", "human"] as const;

  it("parses current and explicit worktree path/ref routes", () => {
    expect(parseArgs([...base, "--checkout", "current"])).toEqual({
      command: "create", title: "T", description: "D", creator: "C", role: "human", checkout: { kind: "current" },
    });
    expect(parseArgs([...base, "--checkout", "worktree:/tmp/tut-a", "--checkout-ref", "task-a"])).toEqual({
      command: "create", title: "T", description: "D", creator: "C", role: "human",
      checkout: { kind: "worktree", path: "/tmp/tut-a", ref: "task-a" },
    });
    expect(parseArgs([...base, "--checkout", "worktree", "--checkout-path", "/tmp/tut-b"])).toMatchObject({
      checkout: { kind: "worktree", path: "/tmp/tut-b" },
    });
  });

  it("rejects a worktree without a path and current plus worktree fields", () => {
    expect(parseArgs([...base, "--checkout", "worktree"]).command).toBe("usage");
    expect(parseArgs([...base, "--checkout", "current", "--checkout-path", "/tmp/tut-c"]).command).toBe("usage");
    // Ref-only is rejected on every spelling; the error must not guide
    // toward ref-only usage (that route can never launch).
    for (const args of [
      [...base, "--checkout-ref", "task-a"],
      [...base, "--checkout", "worktree", "--checkout-ref", "task-a"],
      [...base, "--checkout-kind", "worktree", "--checkout-ref", "task-a"],
      [...base, "--checkout", JSON.stringify({ kind: "worktree", ref: "task-a" })],
    ]) {
      const parsed = parseArgs(args);
      expect(parsed.command).toBe("usage");
      if (parsed.command === "usage") {
        expect(parsed.error).toContain("requires a path");
        // The message must not guide toward ref-only usage.
        expect(parsed.error).not.toContain("--checkout-ref");
      }
    }
  });

  it("runCreate warns without blocking when the worktree path does not exist", async () => {
    vi.mocked(hubCreate).mockResolvedValue({ task_id: "warn-1", status: "implementing", version: 0 });
    const io = captureIo();
    try {
      const missing = path.join(os.tmpdir(), "tut-no-such-worktree-xyz");
      const code = await main([...base, "--flow", "direct", "--checkout", `worktree:${missing}`]);
      expect(code).toBe(0);
      expect(io.out()).toBe('{"task_id":"warn-1","status":"implementing","version":0}\n');
      expect(io.err()).toContain("warning: worktree checkout path");
      expect(io.err()).toContain("does not exist yet");
      expect(vi.mocked(hubCreate)).toHaveBeenCalledWith("http://127.0.0.1:3001", expect.objectContaining({
        checkout: { kind: "worktree", path: missing },
      }));
    } finally {
      io.restore();
    }
  });

  it("runCreate stays silent when the worktree path exists", async () => {
    vi.mocked(hubCreate).mockResolvedValue({ task_id: "warn-0", status: "implementing", version: 0 });
    const real = mkdtempSync(path.join(os.tmpdir(), "tut-real-worktree-"));
    const io = captureIo();
    try {
      const code = await main([...base, "--flow", "direct", "--checkout", `worktree:${real}`]);
      expect(code).toBe(0);
      expect(io.err()).not.toContain("warning");
    } finally {
      io.restore();
      rmSync(real, { recursive: true, force: true });
    }
  });

  it("runCreate forwards an explicit checkout route", async () => {
    vi.mocked(hubCreate).mockResolvedValue({ task_id: "checkout-1", status: "implementing", version: 0 });
    const io = captureIo();
    try {
      await main([...base, "--flow", "direct", "--checkout", "worktree:/tmp/tut-a"]);
      expect(vi.mocked(hubCreate)).toHaveBeenCalledWith("http://127.0.0.1:3001", {
        title: "T",
        description: "D",
        creator: "C",
        role: "human",
        flow: "direct",
        checkout: { kind: "worktree", path: "/tmp/tut-a" },
      });
    } finally {
      io.restore();
    }
  });
});

// --- single-source default URLs ----------------------------------------------------

describe("default URL/port convergence", () => {
  it("parsers and handlers derive from the exported single-source constants", () => {
    expect(DEFAULT_HUB_URL).toBe("http://127.0.0.1:3001");
    expect(DEFAULT_EVENT_PORT).toBe(3002);
    expect(parseArgs(["notify"])).toMatchObject({ command: "notify", url: DEFAULT_HUB_URL, eventPort: DEFAULT_EVENT_PORT });
    expect(parseArgs(["mode", "auto"])).toMatchObject({ command: "mode", url: DEFAULT_HUB_URL });
    expect(parseArgs(["start-next"])).toMatchObject({ command: "start-next", url: DEFAULT_HUB_URL });
    expect(parseArgs(["watch"])).toMatchObject({ command: "watch", url: DEFAULT_HUB_URL });
  });

  it("structural guard: the quoted hub-url literal appears exactly once across the CLI modules", () => {
    // The constant's definition is the ONLY quoted literal; a re-forked copy
    // in a parser, handler, or rendered command trips this count.
    const cliDir = path.resolve(import.meta.dirname, "../../../src/core/cli");
    const src = [path.resolve(cliDir, "../cli.ts"),
      ...readdirSync(cliDir).filter(name => name.endsWith(".ts")).map(name => path.join(cliDir, name))]
      .map(file => readFileSync(file, "utf8")).join("\n");
    expect(src.split('"http://127.0.0.1:3001"').length - 1).toBe(1);
  });

  it("USAGE teaches the multi-hub --url discipline and documents up --event-port", () => {
    expect(USAGE).toContain("verified via /state.hub_root");
    expect(USAGE).toContain("tut up [--url <u>] [--event-port <p>] [--root <dir>] [--adopt] [--dry-run]");
  });
});

// --- unified HUB_UNREACHABLE diagnosis ----------------------------------------------

describe("HUB_UNREACHABLE unification", () => {
  it("start-next against a refused hub prints the unified first line", async () => {
    // A really-free port: nothing listens, fetch fails at the TCP level.
    const server = http.createServer(() => undefined);
    const freePort: number = await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
    await new Promise((resolve) => server.close(() => resolve(undefined)));
    const io = captureIo();
    try {
      const code = await main(["start-next", "t1", "--url", `http://127.0.0.1:${freePort}`]);
      expect(code).toBe(1);
      const first = io.err().split("\n")[0] ?? "";
      expect(first.startsWith(`HUB_UNREACHABLE: cannot reach the Hub at http://127.0.0.1:${freePort} (`)).toBe(true);
      expect(first.endsWith("— start it with: tut serve")).toBe(true);
    } finally {
      io.restore();
    }
  });

  it("a non-network failure keeps its command context (watch on an HTTP 500)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("boom", { status: 500 })),
    );
    const io = captureIo();
    try {
      const code = await main(["watch", "t1"]);
      expect(code).toBe(1);
      // Not HUB_UNREACHABLE: the hub answered, it is just unhealthy — the
      // command-context flavor stays (and no clamp note: the 5s default).
      expect(io.err()).toContain("tut: cannot read state from http://127.0.0.1:3001: HTTP 500");
      expect(io.err()).not.toContain("HUB_UNREACHABLE");
    } finally {
      io.restore();
      vi.unstubAllGlobals();
    }
  });
});

// --- bounded fetch (CLI half) -------------------------------------------------------

describe("CLI-side fetch timeout wiring", () => {
  it("every raw CLI fetch carries a 10s abort signal", async () => {
    expect(CLI_FETCH_TIMEOUT_MS).toBe(10_000);
    // Capture the RequestInit mode passes to fetch: the signal is wired at
    // every call site (mode's POST here; /state and the up probes share the
    // same helper), and the deadline value is pinned above.
    const fetchMock = vi.fn(async (_input: unknown, _init?: RequestInit) =>
      new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const io = captureIo();
    try {
      await main(["mode", "auto", "--url", "http://127.0.0.1:1"]);
      expect(fetchMock).toHaveBeenCalled();
      const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect((init?.signal as AbortSignal).aborted).toBe(false);
    } finally {
      io.restore();
      vi.unstubAllGlobals();
    }
  });
});

// --- create warns on unconventional roles --------------------------------------------

describe("create unknown-role warning", () => {
  const base = ["create", "--title", "T", "--description", "D", "--creator", "C"] as const;

  it("preserves the self-reported creator role without inventing a launch fallback", async () => {
    vi.mocked(hubCreate).mockResolvedValue({ task_id: "role-1", status: "designing", version: 0 });
    const io = captureIo();
    try {
      const code = await main([...base, "--role", "architekt"]); // typo shape
      expect(code).toBe(0); // non-blocking: the task is still created
      expect(io.err()).toBe("");
      expect(vi.mocked(hubCreate)).toHaveBeenCalledWith("http://127.0.0.1:3001", expect.objectContaining({ role: "architekt" }));
    } finally {
      io.restore();
    }
  });

  it("conventional roles (three seats + human) stay silent", async () => {
    vi.mocked(hubCreate).mockResolvedValue({ task_id: "role-2", status: "designing", version: 0 });
    for (const role of ["architect", "executor", "reviewer", "human"]) {
      const io = captureIo();
      try {
        const code = await main([...base, "--role", role]);
        expect(code).toBe(0);
        expect(io.err()).not.toContain("outside the conventional set");
      } finally {
        io.restore();
      }
    }
  });
});

// --- notify --interval floor ----------------------------------------------------------

describe("notify --interval clamp", () => {
  it("--interval 0 is clamped to the 1s floor with a visible note; larger values pass through", async () => {
    vi.mocked(runNotify).mockResolvedValue(undefined);
    const io = captureIo();
    try {
      let code = await main(["notify", "--interval", "0"]);
      expect(code).toBe(0);
      expect(io.err()).toContain("tut: notify: --interval 0 is below the 1s floor — clamped to 1s");
      expect(runNotify).toHaveBeenCalledWith(expect.objectContaining({ interval: 1, eventPort: 3002 }));

      code = await main(["notify", "--interval", "2"]);
      expect(code).toBe(0);
      expect(runNotify).toHaveBeenLastCalledWith(expect.objectContaining({ interval: 2 }));

      io.restore();
      const io2 = captureIo();
      try {
        code = await main(["notify"]);
        expect(code).toBe(0);
        expect(io2.err()).not.toContain("floor"); // the 5s default never clamps
        expect(runNotify).toHaveBeenLastCalledWith(expect.objectContaining({ interval: 5 }));
      } finally {
        io2.restore();
      }
    } finally {
      io.restore();
      vi.mocked(runNotify).mockReset();
    }
  });

  it("the floor is a production constant: no env knob widens it except the dedicated test knob", async () => {
    vi.mocked(runNotify).mockResolvedValue(undefined);
    const io = captureIo();
    try {
      // A random env var must NOT loosen the floor (test knobs are dedicated,
      // never ambient): only TUT_TEST_INTERVAL_FLOOR_SEC does.
      process.env.TUT_SOME_RANDOM_KNOB = "0";
      await main(["notify", "--interval", "0"]);
      expect(runNotify).toHaveBeenLastCalledWith(expect.objectContaining({ interval: 1 }));
    } finally {
      delete process.env.TUT_SOME_RANDOM_KNOB;
      io.restore();
      vi.mocked(runNotify).mockReset();
    }
  });
});

it('prints returned spec warnings to stderr while preserving create JSON and exit zero', async () => {
  const result = {task_id: 'spec-warning', status: 'implementing', version: 0, warning: 'warning: 缺少验收场景节'};
  vi.mocked(hubCreate).mockResolvedValue(result);
  const io = captureIo();
  try {
    expect(await main(['create', '--title', 'spec', '--description', 'legacy', '--creator', 't', '--role', 'human'])).toBe(0);
    expect(JSON.parse(io.out())).toEqual(result);
    expect(io.err()).toContain(result.warning);
  } finally { io.restore(); }
});

describe('tut prune', () => {
  it('requires one task, an operator and a reason, and resolves archive paths from the caller', () => {
    expect(parseArgs(['prune', 'task', '--by=human', '--reason', 'space', '--archive', 'backup', '--url', 'http://127.0.0.1:3200'])).toEqual({
      command: 'prune', task_id: 'task', by: 'human', reason: 'space', archive: path.resolve('backup'), url: 'http://127.0.0.1:3200',
    });
    for (const argv of [[], ['task'], ['task', '--by', 'human'], ['task', '--by', ' ', '--reason', 'x'], ['task', 'other', '--by', 'human', '--reason', 'x'], ['task', '--by', 'human', '--reason', 'x', '--archive='], ['task', '--by', 'human', '--reason', 'x', '--force']]) {
      expect(parseArgs(['prune', ...argv]).command).toBe('usage');
    }
    expect(USAGE).toContain('tut prune <task_id>');
  });

  it('routes the real command through HTTP and reports missing tasks as failures', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'tut-cli-prune-'));
    const root = path.join(tmp, '.context-hub'), store = new Store(root);
    const { task_id: id } = await store.createTask({ title: 'cli disposal', description: 'fixture', creator: 'test', role: 'human', flow: 'direct' });
    await store.append(id, { role: 'human', content_type: 'decision', payload: { summary: 'close', body: 'fixture', decision: 'close' } });
    const server = await startServer({ root, port: 0 });
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true), error = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const args = ['prune', id, '--by', 'authorized human', '--reason', 'fixture space', '--url', server.url];
      expect(await main(args)).toBe(0);
      expect(JSON.parse(String(output.mock.calls.at(-1)?.[0]))).toMatchObject({ task_id: id, by: 'authorized human', reason: 'fixture space' });
      expect(readdirSync(path.join(root, 'tasks'))).not.toContain(id);
      expect(await main(args)).toBe(1); expect(String(error.mock.calls.at(-1)?.[0])).toContain('task not found');
    } finally { output.mockRestore(); error.mockRestore(); await server.close(); rmSync(tmp, { recursive: true, force: true }); }
  });
});
