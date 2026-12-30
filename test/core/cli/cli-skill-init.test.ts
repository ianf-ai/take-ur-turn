import { roleSkillPath } from '../../../src/hub/role-catalog.js';
import { hostSkillFile } from '../../../src/hub/builtin-machine.js';
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// These tests inject a rename() failure to prove init's writes are atomic:
// the mock delegates to the real fs/promises everywhere else.
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  rename: vi.fn(
    async (from: string, to: string) =>
      (await importOriginal<typeof import("node:fs/promises")>()).rename(from, to),
  ),
}));

import { renderBuiltinHostSkill } from "../../../src/core/cli/builtin-host-skill.js";
import { rename } from "node:fs/promises";
import { main, parseArgs, SKILL_ROLES, USAGE } from "../../../src/cli.js";

// tut skill / tut init — the path-free delivery pair: a subcommand that
// prints a role skill (package-relative declaration, zero network) and a
// subcommand that maintains the TUT marker block in a project's AGENTS.md
// (idempotent). Parse layer + real handler through main(); init tests chdir
// into temp dirs (cwd discipline, the same pattern as test/integration/cli/cli-up.test.ts).

const REPO = path.resolve(import.meta.dirname, "../../..");
const SAVED_CWD = process.cwd();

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

function tempProject(): string {
  return mkdtempSync(path.join(os.tmpdir(), "tut-skill-init-"));
}

afterEach(() => {
  process.chdir(SAVED_CWD);
});

// --- parse layer -----------------------------------------------------------------

describe("skill / init: parse layer", () => {
  it("each shipped role parses; SKILL_ROLES is the four-role canon", () => {
    expect([...SKILL_ROLES]).toEqual(["host", "architect", "executor", "reviewer"]);
    for (const role of SKILL_ROLES) {
      expect(parseArgs(["skill", role])).toEqual({ command: "skill", role });
    }
  });

  it("missing role lists the available values", () => {
    expect(parseArgs(["skill"])).toEqual({
      command: "usage",
      error: "skill requires a role: host | architect | executor | reviewer",
    });
  });

  it("illegal role is rejected with the available values", () => {
    expect(parseArgs(["skill", "foo"])).toEqual({
      command: "usage",
      error: "skill role must be host | architect | executor | reviewer, got: foo",
    });
  });

  it("extra positionals and flags are unknown (skill/init take no flags)", () => {
    expect(parseArgs(["skill", "host", "extra"])).toEqual({ command: "usage", error: "unexpected argument: extra" });
    expect(parseArgs(["skill", "host", "--json"])).toEqual({ command: "usage", error: "unknown argument: --json" });
    expect(parseArgs(["init"])).toEqual({ command: "init" });
    expect(parseArgs(["init", "x"])).toEqual({ command: "usage", error: "unexpected argument: x" });
    expect(parseArgs(["init", "--dry-run"])).toEqual({ command: "usage", error: "unknown argument: --dry-run" });
  });

  it("USAGE documents both subcommands", () => {
    expect(USAGE).toContain("tut skill");
    expect(USAGE).toContain("tut init");
  });
});

// --- tut skill: module-relative, zero network -------------------------------------

describe("skill handler", () => {
  it.each([...SKILL_ROLES])("skill %s delivers its runtime text", async (role) => {
    const io = captureIo();
    try {
      const code = await main(["skill", role]);
      expect(code).toBe(0);
      const source = readFileSync(roleSkillPath(role), "utf8");
      const expected = role === "host" ? renderBuiltinHostSkill(source) : source;
      expect(io.out()).toBe(expected.endsWith("\n") ? expected : `${expected}\n`);
    } finally {
      io.restore();
    }
  });

  it("resolution is module-relative, not cwd-relative (runs from any directory)", async () => {
    const far = tempProject();
    process.chdir(far);
    const io = captureIo();
    try {
      const code = await main(["skill", "host"]);
      expect(code).toBe(0);
      const expected = renderBuiltinHostSkill(readFileSync(hostSkillFile('host.md'), "utf8"));
      expect(io.out()).toBe(expected.endsWith("\n") ? expected : `${expected}\n`);
    } finally {
      io.restore();
    }
  });
});

// --- tut init: idempotent AGENTS.md block ------------------------------------------

describe("init handler", () => {
  it("creates AGENTS.md when absent: markers, trigger phrase, tut skill host", async () => {
    const dir = tempProject();
    process.chdir(dir);
    const io = captureIo();
    try {
      const code = await main(["init"]);
      expect(code).toBe(0);
      expect(io.out()).toContain("created");
      const text = readFileSync(path.join(dir, "AGENTS.md"), "utf8");
      expect(text).toContain("<!-- TUT:BEGIN -->");
      expect(text).toContain("<!-- TUT:END -->");
      expect(text).toContain("担任 TUT Host／全程驱动");
      expect(text).toContain("`tut skill host`");
      expect(text).toContain("启动器");
    } finally {
      io.restore();
    }
  });

  it("appends to an existing AGENTS.md without markers, preserving content", async () => {
    const dir = tempProject();
    writeOriginal(dir, "# Project Notes\n\nSome conventions.\n\n\n");
    process.chdir(dir);
    const io = captureIo();
    try {
      const code = await main(["init"]);
      expect(code).toBe(0);
      expect(io.out()).toContain("appended");
      const text = readFileSync(path.join(dir, "AGENTS.md"), "utf8");
      // Original prose intact (trailing blank lines normalized to one
      // separator gap), block appended exactly once, file ends with newline.
      expect(text).toContain("# Project Notes\n\nSome conventions.\n\n<!-- TUT:BEGIN -->");
      expect(countBlocks(text)).toBe(1);
      expect(text.endsWith("<!-- TUT:END -->\n")).toBe(true);
    } finally {
      io.restore();
    }
  });

  it("re-running is idempotent: existing marked block refreshed in place, byte-stable", async () => {
    const dir = tempProject();
    process.chdir(dir);
    const io = captureIo();
    try {
      await main(["init"]);
      const first = readFileSync(path.join(dir, "AGENTS.md"), "utf8");
      const code = await main(["init"]);
      expect(code).toBe(0);
      expect(io.out()).toContain("refreshed");
      const second = readFileSync(path.join(dir, "AGENTS.md"), "utf8");
      expect(second).toBe(first);
      expect(countBlocks(second)).toBe(1);
    } finally {
      io.restore();
    }
  });

  it("a stale marked block (old wording) is refreshed to the current one", async () => {
    const dir = tempProject();
    const stale = "# Notes\n\n<!-- TUT:BEGIN -->\nold wording — no trigger phrase\n<!-- TUT:END -->\n";
    writeOriginal(dir, stale);
    process.chdir(dir);
    const io = captureIo();
    try {
      const code = await main(["init"]);
      expect(code).toBe(0);
      const text = readFileSync(path.join(dir, "AGENTS.md"), "utf8");
      expect(countBlocks(text)).toBe(1);
      expect(text).not.toContain("old wording");
      expect(text).toContain("担任 TUT Host／全程驱动");
      // Prose outside the markers is untouched.
      expect(text.startsWith("# Notes\n\n<!-- TUT:BEGIN -->")).toBe(true);
    } finally {
      io.restore();
    }
  });
});

// --- tut init: full onboarding (.context-hub/ + .gitignore) -----------------------

describe("init onboarding (one command: runtime dir + ignore rule + AGENTS.md block)", () => {
  it("a fresh (non-JS) repo gets .context-hub/, a .gitignore entry, and the AGENTS.md block in one run", async () => {
    const dir = tempProject();
    process.chdir(dir);
    const io = captureIo();
    try {
      const code = await main(["init"]);
      expect(code).toBe(0);
      expect(existsSync(path.join(dir, ".context-hub"))).toBe(true);
      expect(readFileSync(path.join(dir, ".gitignore"), "utf8")).toBe(".context-hub/\n");
      expect(existsSync(path.join(dir, "AGENTS.md"))).toBe(true);
      // tut up's layout guard now passes on this repo (the marker exists).
    } finally {
      io.restore();
    }
  });

  it(".gitignore without the entry: exactly one line appended, existing entries preserved", async () => {
    const dir = tempProject();
    writeFileSync(path.join(dir, ".gitignore"), "node_modules/\ndist/", "utf8"); // no trailing newline
    process.chdir(dir);
    const io = captureIo();
    try {
      const code = await main(["init"]);
      expect(code).toBe(0);
      expect(io.out()).toContain("appended .context-hub/");
      expect(readFileSync(path.join(dir, ".gitignore"), "utf8")).toBe("node_modules/\ndist/\n.context-hub/\n");
    } finally {
      io.restore();
    }
  });

  it("idempotent: an existing ignore line (bare or slashed) means no write, no duplicate", async () => {
    const bare = "node_modules/\n.context-hub\n";
    const slashed = "node_modules/\n.context-hub/\n";
    for (const existing of [bare, slashed]) {
      const dir = tempProject();
      writeFileSync(path.join(dir, ".gitignore"), existing, "utf8");
      process.chdir(dir);
      const io = captureIo();
      try {
        const code = await main(["init"]);
        expect(code).toBe(0);
        expect(io.out()).toContain("already ignores");
        expect(readFileSync(path.join(dir, ".gitignore"), "utf8")).toBe(existing); // byte-untouched
      } finally {
        io.restore();
      }
    }
  });

  it("re-running the whole onboarding is stable (dir exists, ignore present, block refreshed)", async () => {
    const dir = tempProject();
    process.chdir(dir);
    const io = captureIo();
    try {
      await main(["init"]);
      const afterFirst = [
        readFileSync(path.join(dir, ".gitignore"), "utf8"),
        readFileSync(path.join(dir, "AGENTS.md"), "utf8"),
      ];
      const code = await main(["init"]);
      expect(code).toBe(0);
      expect(readFileSync(path.join(dir, ".gitignore"), "utf8")).toBe(afterFirst[0]);
      expect(readFileSync(path.join(dir, "AGENTS.md"), "utf8")).toBe(afterFirst[1]);
    } finally {
      io.restore();
    }
  });
});

function writeOriginal(dir: string, text: string): void {
  writeFileSync(path.join(dir, "AGENTS.md"), text, "utf8");
}

function countBlocks(text: string): number {
  return (text.match(/<!-- TUT:BEGIN -->/g) ?? []).length;
}

// --- init writes are atomic (temp + rename) ---------------------------------------

describe("init atomic writes", () => {
  /** Files in dir ending with the temp suffix — must be none after a healthy init. */
  const leftoverTemps = (dir: string): string[] =>
    readdirSync(dir).filter((f) => f.endsWith(".tmp"));

  it("a healthy init leaves no temp siblings behind", async () => {
    const dir = tempProject();
    writeOriginal(dir, "# Existing prose\n"); // forces both AGENTS.md and .gitignore writes
    process.chdir(dir);
    const io = captureIo();
    try {
      const code = await main(["init"]);
      expect(code).toBe(0);
      expect(leftoverTemps(dir)).toEqual([]);
    } finally {
      io.restore();
    }
  });

  it("a write interrupted between temp and rename cannot truncate existing content", async () => {
    const dir = tempProject();
    const gitignore = "# project ignores\nnode_modules/\n"; // no .context-hub entry → append path
    writeFileSync(path.join(dir, ".gitignore"), gitignore, "utf8");
    const agents = "# Precious project conventions\n\nNever delete this prose.\n";
    writeOriginal(dir, agents);
    process.chdir(dir);
    // Kill the swap, not the temp write: every rename() fails this run.
    vi.mocked(rename).mockRejectedValue(new Error("injected: renamed mid-flight"));
    const io = captureIo();
    try {
      const code = await main(["init"]);

      expect(code).toBe(1);
      expect(io.err()).toContain("tut: cannot write");
      // The inviolable property: an interrupted write leaves the ORIGINAL
      // bytes — the old direct write truncated these files on a mid-write kill.
      expect(readFileSync(path.join(dir, ".gitignore"), "utf8")).toBe(gitignore);
      expect(readFileSync(path.join(dir, "AGENTS.md"), "utf8")).toBe(agents);
    } finally {
      io.restore();
      vi.mocked(rename).mockRestore();
    }
  });

  it("a failed swap cleans its temp sibling up (no dot-tmp litter)", async () => {
    const dir = tempProject();
    writeOriginal(dir, "# Existing\n");
    process.chdir(dir);
    vi.mocked(rename).mockRejectedValue(new Error("injected"));
    const io = captureIo();
    try {
      const code = await main(["init"]);
      expect(code).toBe(1);
      expect(leftoverTemps(dir)).toEqual([]);
    } finally {
      io.restore();
      vi.mocked(rename).mockRestore();
    }
  });
});
