import { roleSkillPath } from '../../../src/hub/role-catalog.js';
/**
 * Read-path cache protocol tests:
 * structural, readFile-counting assertions through a counting fs mock — the
 * gate table's "/state 构建记录读次数 = N 次 readdir + 仅新记录" in vitest form.
 *
 * Protocol under test (src/store.ts TaskFoldCache):
 *   - token hit (directory's fold-relevant names unchanged) → ZERO record reads
 *   - external record-file addition → ONLY the additions read, folded onto the cursor
 *   - deletion / non-record additions (recovery artifacts) → cold full re-read
 *   - in-place content edits are OUTSIDE the token's resolution (name list is
 *     the invalidation medium — pinned here as the designed boundary, with the
 *     two detection paths that DO see them: cold store, next name change)
 *   - per-task mutation queues: different tasks' appends never queue behind
 *     each other; same-task appends stay serialized; createTask keeps the
 *     global slug mutex
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";

// Counting seam: every readFile/writeFile through node:fs/promises is counted
// (record-file reads by name pattern; meta reads separately; controllable
// write gates for the concurrency tests). Real fs still backs everything.
const fsm = vi.hoisted(() => ({
  blobGate: undefined as undefined | (() => Promise<void>),
  blobReads: 0,
  blobProbes: 0,
  recordReads: 0,
  metaReads: 0,
  workspaceReads: 0,
  slowWrites: new Map<string, () => Promise<void>>(),
  writeFileHits: [] as string[],
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: (async (...args: Parameters<typeof actual.open>) => {
      const file = await actual.open(...args);
      if (String(args[0]).includes('workflow-snapshots')) {
        fsm.blobProbes++;
        const read = file.readFile.bind(file);
        file.readFile = (async (...rest: Parameters<typeof read>) => {
          fsm.blobReads++;
          await fsm.blobGate?.();
          return read(...rest);
        }) as typeof file.readFile;
      }
      return file;
    }) as typeof actual.open,
    readFile: (async (p: unknown, ...rest: unknown[]) => {
      const s = String(p);
      // record files only: v<digits>.<type>.json — NOT .recovered/.tmp/meta
      if (/[/\\]v\d+\.[a-zA-Z0-9._-]+\.json$/u.test(s)) fsm.recordReads += 1;
      if (s.endsWith("meta.json")) fsm.metaReads += 1;
      if (s.endsWith("workspace.json")) fsm.workspaceReads += 1;
      return (actual.readFile as (p: unknown, ...rest: unknown[]) => Promise<unknown>)(p, ...rest);
    }) as typeof actual.readFile,
    writeFile: (async (p: unknown, ...rest: unknown[]) => {
      const s = String(p);
      fsm.writeFileHits.push(s);
      const gate = fsm.slowWrites.get(s);
      if (gate !== undefined) await gate();
      return (actual.writeFile as (p: unknown, ...rest: unknown[]) => Promise<unknown>)(p, ...rest);
    }) as typeof actual.writeFile,
  };
});

import { RequestMetrics } from "../../../src/hub/request-metrics.js";
import { Store } from "../../../src/hub/store.js";
import type { ContextRecord } from "../../../src/protocol/types.js";

const payload = { summary: "s", body: "b" };

let tmp: string;
let root: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "tut-store-cache-"));
  root = path.join(tmp, ".context-hub");
  fsm.blobGate = undefined;
  fsm.blobReads = 0;
  fsm.blobProbes = 0;
  fsm.recordReads = 0;
  fsm.metaReads = 0;
  fsm.workspaceReads = 0;
  fsm.slowWrites.clear();
  fsm.writeFileHits.length = 0;
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function recordPath(taskId: string, version: number, type = "note"): string {
  return path.join(root, "tasks", taskId, `v${String(version).padStart(3, "0")}.${type}.json`);
}

/** Externally land a record file (another process / git pull). */
function externalRecord(taskId: string, version: number, type = "note"): void {
  const record: ContextRecord = {
    version,
    task_id: taskId,
    role: "executor",
    content_type: type,
    timestamp: new Date().toISOString(),
    payload,
  };
  writeFileSync(recordPath(taskId, version, type), JSON.stringify(record, null, 2) + "\n", "utf8");
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("cache protocol: listTasks / snapshotTasks", () => {
  it("directory unchanged → the second listTasks reads ZERO record files (§4.4 regression guard)", async () => {
    const store = new Store(root);
    await store.createTask({ title: "Cache Me", description: "d", creator: "a", role: "human" });
    for (let i = 0; i < 5; i++) {
      await store.append("cache-me", { role: "executor", content_type: "note", payload });
    }
    fsm.recordReads = 0;
    const first = await store.listTasks();
    expect(first).toHaveLength(1);
    const coldReads = fsm.recordReads; // append already warmed the cache — but listTasks may fold cold if names changed; here they did not
    await store.listTasks();
    expect(fsm.recordReads).toBe(coldReads); // no ADDITIONAL record reads
    // And against a cache-less store the first list DOES read records:
    const fresh = new Store(root);
    fsm.recordReads = 0;
    await fresh.listTasks();
    expect(fsm.recordReads).toBe(5);
    // …while its second call reads none (unchanged directory means no record reads).
    fsm.recordReads = 0;
    await fresh.listTasks();
    expect(fsm.recordReads).toBe(0);
  });

  it("second snapshotTasks on an unchanged tree reads zero record files and one meta per task", async () => {
    const store = new Store(root);
    await store.createTask({ title: "Snap A", description: "d", creator: "a", role: "human" });
    await store.createTask({ title: "Snap B", description: "d", creator: "a", role: "human" });
    await store.append("snap-a", { role: "executor", content_type: "note", payload });
    await store.snapshotTasks(); // warm
    fsm.recordReads = 0;
    fsm.metaReads = 0;
    const snap = await store.snapshotTasks();
    expect(snap.tasks).toHaveLength(2);
    expect(fsm.recordReads).toBe(0);
    expect(fsm.metaReads).toBe(2); // meta stays authoritative operation state — always re-read
  });

  it("external record addition invalidates the token: only the ADDED file is read, folded onto the cursor", async () => {
    const store = new Store(root);
    await store.createTask({ title: "Ext Add", description: "d", creator: "a", role: "human" });
    for (let i = 1; i <= 4; i++) {
      await store.append("ext-add", { role: "executor", content_type: "note", payload });
    }
    await store.listTasks(); // warm (append bookkeeping already warm, but be explicit)
    externalRecord("ext-add", 5, "note");

    fsm.recordReads = 0;
    const listed = await store.listTasks();
    expect(fsm.recordReads).toBe(1); // exactly the addition
    // /state reports the disk-max version (5): an externally landed record
    // must lift the version version-diff consumers see,
    // so a governed pull surfaces it next round — meta.version itself stays
    // 4 and is healed on the next hub append (unchanged 0.6.0 semantics).
    expect(listed[0]!.version).toBe(5);
    // The externally appended note folds: status unchanged (note in designing), no warnings.
    expect(listed[0]!.needs_attention).toBe(false);
    // Steady state again: zero reads.
    fsm.recordReads = 0;
    await store.listTasks();
    expect(fsm.recordReads).toBe(0);
  });

  it("external addition that changes the derived status folds through the cursor (full-flow design → implementing)", async () => {
    const store = new Store(root);
    await store.createTask({ title: "Ext Design", description: "d", creator: "a", role: "human" });
    await store.listTasks();
    externalRecord("ext-design", 1, "design");

    const listed = await store.listTasks();
    expect(listed[0]!.status).toBe("implementing"); // incremental fold of v1 design
    expect(listed[0]!.waiting_for).toBe("agent:executor");
  });

  it("external DELETION forces the cold path (full re-read of what remains)", async () => {
    const store = new Store(root);
    await store.createTask({ title: "Ext Del", description: "d", creator: "a", role: "human" });
    for (let i = 1; i <= 3; i++) {
      await store.append("ext-del", { role: "executor", content_type: "note", payload });
    }
    await store.listTasks();
    rmSync(recordPath("ext-del", 3), { force: true });

    fsm.recordReads = 0;
    await store.listTasks();
    expect(fsm.recordReads).toBe(2); // cold re-read of the survivors, not an extension
    fsm.recordReads = 0;
    await store.listTasks();
    expect(fsm.recordReads).toBe(0);
  });

  it("project scope health probe is cached the same way (token hit reads nothing)", async () => {
    const store = new Store(root);
    await store.append("project", { role: "human", content_type: "note", payload });
    await store.append("project", { role: "human", content_type: "note", payload });
    await store.listTasks(); // warm
    fsm.recordReads = 0;
    const all = await store.listTasks();
    expect(all.find((t) => t.task_id === "project")).toBeDefined();
    expect(fsm.recordReads).toBe(0);
    externalRecord("project", 3, "note");
    fsm.recordReads = 0;
    await store.listTasks();
    expect(fsm.recordReads).toBe(1); // only the addition probed
  });
});

describe("cache protocol: append pre-write fold", () => {
  it("warm append reads ZERO record files regardless of sequence length (slope ≈ 0)", async () => {
    const store = new Store(root);
    await store.createTask({ title: "Warm Append", description: "d", creator: "a", role: "human" });
    for (let i = 0; i < 20; i++) {
      await store.append("warm-append", { role: "executor", content_type: "note", payload });
    }
    fsm.recordReads = 0;
    const landed = await store.append("warm-append", { role: "executor", content_type: "note", payload });
    expect(landed.version).toBe(21);
    expect(fsm.recordReads).toBe(0);
  });

  it("cold-store append folds the sequence once (then warm appends read nothing)", async () => {
    const store = new Store(root);
    await store.createTask({ title: "Cold Append", description: "d", creator: "a", role: "human" });
    for (let i = 1; i <= 6; i++) externalRecord("cold-append", i, "note");
    fsm.recordReads = 0;
    const landed = await store.append("cold-append", { role: "executor", content_type: "note", payload });
    expect(landed.version).toBe(7);
    expect(fsm.recordReads).toBe(6); // one cold pass
    fsm.recordReads = 0;
    await store.append("cold-append", { role: "executor", content_type: "note", payload });
    expect(fsm.recordReads).toBe(0);
  });

  it("a corrupt record arriving as a NEW name rejects the warm append before anything lands", async () => {
    const store = new Store(root);
    await store.createTask({ title: "Warm Reject", description: "d", creator: "a", role: "human" });
    await store.append("warm-reject", { role: "executor", content_type: "note", payload });
    writeFileSync(recordPath("warm-reject", 2), "{ torn", "utf8"); // external torn write
    await expect(
      store.append("warm-reject", { role: "executor", content_type: "note", payload }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(fsm.recordReads).toBe(1); // the extension read that found the damage
  });
});

describe("cache protocol: readTask since_version", () => {
  it("warm readTask since_version opens only files ≥ since_version", async () => {
    const store = new Store(root);
    await store.createTask({ title: "Since Read", description: "d", creator: "a", role: "human" });
    for (let i = 0; i < 6; i++) {
      await store.append("since-read", { role: "executor", content_type: "note", payload });
    }
    await store.listTasks(); // warm the fold cache
    fsm.recordReads = 0;
    const read = await store.readTask("since-read", 4);
    expect(read.versions.map((r) => r.version)).toEqual([4, 5, 6]);
    expect(read.status).toBe("designing"); // from the cache cursor, no old-file reads
    expect(fsm.recordReads).toBe(3);
  });

  it("(store leg): since_version = last+1 with nothing new reads ZERO record files and returns empty versions", async () => {
    // The notifier's governed pull passes cached.version + 1 against the
    // INCLUSIVE wire contract — with no new records that reads and returns
    // nothing (the old protocol passed the cached max itself and re-read
    // the tail every quiet round).
    const store = new Store(root);
    await store.createTask({ title: "Beyond Last", description: "d", creator: "a", role: "human" });
    await store.append("beyond-last", { role: "architect", content_type: "design", payload });
    await store.append("beyond-last", { role: "executor", content_type: "code_changes", payload });
    await store.append("beyond-last", { role: "executor", content_type: "note", payload });
    await store.readTask("beyond-last"); // warm
    fsm.recordReads = 0;
    const read = await store.readTask("beyond-last", 4); // last is 3 — nothing ≥ 4
    expect(read.versions).toEqual([]);
    expect(read.status).toBe("revising"); // v3 executor note in reviewing reclaims the turn — still derived, never from meta
    expect(fsm.recordReads).toBe(0);
    // v4 lands externally: the next since=4 read opens ONLY the new file.
    externalRecord("beyond-last", 4, "note");
    fsm.recordReads = 0;
    const delta = await store.readTask("beyond-last", 4);
    expect(delta.versions.map((r) => r.version)).toEqual([4]);
    expect(fsm.recordReads).toBe(1);
  });

  it("alias record file names fold by their REAL name — versions, warnings shape, and status match a name-blind cold fold", async () => {
    // recordFileVersion accepts ANY v<digits>.<type>.json — v1.foreign.json is
    // a legal alias of v001.…: same version, and the file-name type segment
    // need not match the record's content_type. The cold readTask reuses the
    // records it already opened keyed by the REAL file name; synthesizing a
    // name back from content used to collapse the two files onto one key and
    // fold the wrong record twice (status designed "designing"
    // where the honest fold says "closed").
    const store = new Store(root);
    await store.createTask({ title: "Alias Fold", description: "d", creator: "a", role: "human" });
    const dir = path.join(root, "tasks", "alias-fold");
    const closeRecord: ContextRecord = {
      version: 1,
      task_id: "alias-fold",
      role: "human",
      content_type: "decision",
      timestamp: new Date().toISOString(),
      payload: { summary: "close", body: "b", decision: "close" },
    };
    const approveRecord: ContextRecord = {
      version: 1,
      task_id: "alias-fold",
      role: "human",
      content_type: "decision",
      timestamp: new Date().toISOString(),
      payload: { summary: "approve", body: "b", decision: "approve" },
    };
    writeFileSync(path.join(dir, "v001.decision.json"), JSON.stringify(closeRecord, null, 2) + "\n", "utf8");
    writeFileSync(path.join(dir, "v1.foreign.json"), JSON.stringify(approveRecord, null, 2) + "\n", "utf8");

    const read = await store.readTask("alias-fold");
    expect(read.versions).toHaveLength(2); // both files consumed — no alias swallowed
    expect(read.status).toBe("closed"); // close folds first; the duplicate approve hits CLOSED_ABSORB
    // Same-version different-content duplicate → structural warning visible on /state.
    const listed = await store.listTasks();
    expect(listed[0]!.needs_attention).toBe(true);
    // A second, cache-less Store must agree bit-for-bit (fold does not depend
    // on the alreadyRead reuse), and a THIRD read on the warm store too.
    const fresh = new Store(root);
    const freshRead = await fresh.readTask("alias-fold");
    expect(freshRead.status).toBe(read.status);
    expect(freshRead.versions).toEqual(read.versions);
    const again = await store.readTask("alias-fold");
    expect(again.status).toBe(read.status);
    expect(again.versions).toEqual(read.versions);
  });

  it("(read-count leg): canonical since_version reads keep their optimization with the real-name reuse", async () => {
    const store = new Store(root);
    await store.createTask({ title: "Alias Since", description: "d", creator: "a", role: "human" });
    externalRecord("alias-since", 1, "design");
    externalRecord("alias-since", 2, "code_changes");
    fsm.recordReads = 0;
    const read = await store.readTask("alias-since", 2); // cold: fold needs v1, response needs v2
    expect(read.versions.map((r) => r.version)).toEqual([2]);
    expect(read.status).toBe("reviewing");
    expect(fsm.recordReads).toBe(2); // v1 (fold) + v2 (response) — v2 is NOT read twice
    fsm.recordReads = 0;
    await store.readTask("alias-since", 2); // warm
    expect(fsm.recordReads).toBe(1); // only v2 opened
  });

  it("cold readTask since_version folds the full sequence once (status is derived, never trusted from meta)", async () => {
    const store = new Store(root);
    await store.createTask({ title: "Cold Since", description: "d", creator: "a", role: "human" });
    externalRecord("cold-since", 1, "design");
    externalRecord("cold-since", 2, "code_changes");
    fsm.recordReads = 0;
    const read = await store.readTask("cold-since", 2);
    expect(read.versions.map((r) => r.version)).toEqual([2]);
    expect(read.status).toBe("reviewing");
    expect(fsm.recordReads).toBe(2); // cold fold needed both; the response needed only v2
    // Warm: same call now reads only v2.
    fsm.recordReads = 0;
    await store.readTask("cold-since", 2);
    expect(fsm.recordReads).toBe(1);
  });

  it("audit order and version filtering are preserved (ascending, ≥ since_version)", async () => {
    const store = new Store(root);
    await store.createTask({ title: "Order Check", description: "d", creator: "a", role: "human" });
    for (let i = 0; i < 4; i++) {
      await store.append("order-check", { role: "executor", content_type: "note", payload });
    }
    const read = await store.readTask("order-check", 2);
    expect(read.versions.map((r) => r.version)).toEqual([2, 3, 4]);
  });
});

describe("cache protocol boundaries (pinned, by design)", () => {
  it("in-place content corruption of an already-folded file is invisible to a warm store — restart or deletion surfaces it", async () => {
    const store = new Store(root);
    await store.createTask({ title: "Blind Spot", description: "d", creator: "a", role: "human" });
    await store.append("blind-spot", { role: "executor", content_type: "note", payload });
    writeFileSync(recordPath("blind-spot", 1), "{ rot", "utf8"); // same name, new bytes

    // Warm store: token hit — the fold is not re-run (name list unchanged).
    const warm = await store.snapshotTasks();
    expect(warm.degraded).toEqual([]); // the designed boundary: the token cannot see bytes
    // A fresh process (restart / CLI one-shot) folds the damage immediately.
    const fresh = new Store(root);
    const cold = await fresh.snapshotTasks();
    expect(cold.degraded).toEqual(["blind-spot"]);
    // Even a NEW record file (v2) does not surface v1's rot on the warm
    // store: the extension path reads only the ADDITION. (A deletion — or
    // restart — is what forces the cold re-read; pinned as the protocol.)
    externalRecord("blind-spot", 2, "note");
    const stillWarm = await store.snapshotTasks();
    expect(stillWarm.degraded).toEqual([]);
    rmSync(recordPath("blind-spot", 2), { force: true });
    const afterDeletion = await store.snapshotTasks();
    expect(afterDeletion.degraded).toEqual(["blind-spot"]); // cold path re-read v1 → rot surfaces
  });

  it("repairMeta with a different flow voids the cached cursor (flow selects the table)", async () => {
    const store = new Store(root);
    await store.createTask({ title: "Flow Swap", description: "d", creator: "a", role: "human" });
    externalRecord("flow-swap", 1, "code_changes");
    await store.listTasks(); // warm: FULL flow folds code_changes from designing → OUT_OF_TABLE warning
    const before = await store.listTasks();
    expect(before[0]!.needs_attention).toBe(true);
    expect(before[0]!.status).toBe("designing");

    // Rebuild meta as direct (records untouched) — the fold must re-run under
    // the new table: direct starts implementing, code_changes → reviewing.
    writeFileSync(path.join(root, "tasks", "flow-swap", "meta.json"), "{ broken", "utf8");
    await store.repairMeta("flow-swap", { flow: "direct" });
    await store.freezeExisting();
    const after = await store.listTasks();
    expect(after[0]!.status).toBe("reviewing"); // direct table through the SAME records
    expect(after[0]!.needs_attention).toBe(false);
  });
});

describe("per-task mutation queues", () => {
  it("repair, recovery and append share one lane in invocation order while another task progresses", async () => {
    const store = new Store(root);
    await store.createTask({ title: "Mixed Lane", description: "d", creator: "a", role: "human" });
    await store.createTask({ title: "Other Lane", description: "d", creator: "a", role: "human" });
    externalRecord("mixed-lane", 1, "design");
    const original = recordPath("mixed-lane", 1, "design");
    const snapshot = path.join(tmp, "snapshot.json");
    writeFileSync(snapshot, readFileSync(original));
    writeFileSync(original, "{ broken record");
    const meta = path.join(root, "tasks", "mixed-lane", "meta.json");
    writeFileSync(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, "utf8")), version: -1 }));

    const gate = deferred();
    const gatedTemp = `${meta}.${process.pid}.tmp`;
    fsm.writeFileHits.length = 0;
    fsm.slowWrites.set(gatedTemp, () => gate.promise);
    // No await between calls: preparing recovery must not move admission
    // behind the immediately following operation on the same task.
    const repair = store.repairMeta("mixed-lane", { flow: "full" });
    const recovery = store.recoverRecord("mixed-lane", { record_file: "v001.design.json", from_path: snapshot });
    const append = store.append("mixed-lane", { role: "executor", content_type: "code_changes", payload });
    const settled = Promise.allSettled([repair, recovery, append]);
    try {
      await vi.waitFor(() => expect(fsm.writeFileHits).toContain(gatedTemp));
      await expect(store.append("other-lane", { role: "executor", content_type: "note", payload }))
        .resolves.toMatchObject({ version: 1 });
      expect(existsSync(`${original}.recovered`)).toBe(false);
      expect(existsSync(recordPath("mixed-lane", 2, "code_changes"))).toBe(false);
    } finally {
      gate.resolve();
      await settled;
    }
    await expect(repair).resolves.toMatchObject({ version: 1 });
    await expect(recovery).resolves.toMatchObject({ seq: 1 });
    await expect(append).resolves.toMatchObject({ version: 2, status: "reviewing" });
    expect(readFileSync(original, "utf8")).toBe("{ broken record");
    expect(await store.readTask("mixed-lane")).toEqual(await new Store(root).readTask("mixed-lane"));
  });

  it("a rejected repair releases the same task lane for a following append", async () => {
    const store = new Store(root);
    await store.createTask({ title: "Failed Repair", description: "d", creator: "a", role: "human" });
    const repair = store.repairMeta("failed-repair", {});
    const append = store.append("failed-repair", { role: "executor", content_type: "note", payload });
    const results = await Promise.allSettled([repair, append]);
    expect(results[0]).toMatchObject({ status: "rejected", reason: { code: "VALIDATION_ERROR" } });
    expect(results[1]).toMatchObject({ status: "fulfilled", value: { version: 1 } });
  });

  it("appends to DIFFERENT tasks do not queue behind each other", async () => {
    const store = new Store(root);
    await store.createTask({ title: "Lane One", description: "d", creator: "a", role: "human" });
    await store.createTask({ title: "Lane Two", description: "d", creator: "a", role: "human" });
    // Gate lane-one's RECORD write (the store writes temp-then-link, so the
    // gated path is the temp sibling); lane-two's append must complete while it waits.
    const gate = deferred();
    const gatedTemp = `${recordPath("lane-one", 1)}.${process.pid}.tmp`;
    fsm.slowWrites.set(gatedTemp, () => gate.promise);

    const slow = store.append("lane-one", { role: "executor", content_type: "note", payload });
    await vi.waitFor(() => {
      if (!fsm.writeFileHits.includes(gatedTemp)) throw new Error("gated write not started");
    });

    let fastDone = false;
    const fast = store.append("lane-two", { role: "executor", content_type: "note", payload }).then((r) => {
      fastDone = true;
      return r;
    });
    await vi.waitFor(() => {
      if (!fastDone) throw new Error("lane-two append still queued");
    });
    expect(fastDone).toBe(true); // did NOT wait for lane-one's gated write

    gate.resolve();
    const slowResult = await slow;
    expect(slowResult.version).toBe(1);
    expect((await fast).version).toBe(1);
  });

  it("appends to the SAME task stay serialized (version monotonicity under concurrency)", async () => {
    const store = new Store(root);
    await store.createTask({ title: "Same Lane", description: "d", creator: "a", role: "human" });
    const results = await Promise.all(
      Array.from({ length: 8 }, () => store.append("same-lane", { role: "executor", content_type: "note", payload })),
    );
    expect(results.map((r) => r.version).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("concurrent createTask with the SAME title still yields distinct slugs (global mutex preserved)", async () => {
    const store = new Store(root);
    const created = await Promise.all(
      Array.from({ length: 6 }, () =>
        store.createTask({ title: "Duel", description: "d", creator: "a", role: "human" }),
      ),
    );
    const ids = created.map((c) => c.task_id);
    expect(new Set(ids).size).toBe(6);
    for (const id of ids) expect(id).toMatch(/^duel(-[a-z0-9]{4})?$/u);
  });

  it("a queued lane is reclaimed — the task-tail map stays bounded", async () => {
    const store = new Store(root);
    await store.createTask({ title: "Reclaim", description: "d", creator: "a", role: "human" });
    await store.append("reclaim", { role: "executor", content_type: "note", payload });
    const tails = (store as unknown as { taskTails: Map<string, unknown> }).taskTails;
    expect(tails.size).toBe(0); // settled tail reclaimed, not accumulated
  });
});

describe('lint cache continuity', () => {
  it('folds only new records while retaining pending fail_design across readers', async () => {
    const store = new Store(root);
    const { task_id } = await store.createTask({title: 'lint cache', description: '## 验收场景\n1. result', creator: 't', role: 'human'});
    const reader = new Store(root);
    for (const content_type of ['design', 'code_changes', 'review', 'design']) {
      await store.append(task_id, {role: 'executor', content_type, payload: {...payload, verdict: 'fail_design', body: '## 退出条件逐条核验\n1. 满足 — checked\n## 超出规格的改动\n无'}});
      fsm.recordReads = 0;
      await reader.listTasks();
      expect(fsm.recordReads).toBe(1);
      fsm.recordReads = 0;
      await reader.listTasks();
      expect(fsm.recordReads).toBe(0);
    }
    for (const active of [store, reader, new Store(root)]) {
      await active.readTask(task_id, 5); // no record payload to load, primes a cold cursor
      fsm.recordReads = 0;
      const result = await active.append(task_id, {role: 'executor', content_type: 'code_changes', payload});
      expect(result.warnings?.some(w => w.code === 'EXPECTED_REVISION')).toBe(true);
      expect(fsm.recordReads).toBe(0);
    }
  });
});

describe('publication_options read consistency', () => {
  it('uses the full observed log for empty/inclusive increments in cold and warm stores, without extra reads/writes', async () => {
    const { FOLD_MACHINE: legacyMachine, publicationOptions } = await import('../../../src/hub/publication-protocol.js');
    const FOLD_MACHINE = { ...legacyMachine, rules: legacyMachine.rules.map(r => r.id === 'approve' ? { ...r, to: 'closed' } : r) };
    const store = new Store(root);
    for (const flow of ['full', 'direct', 'solo', 'design'] as const) {
      const { task_id } = await store.createTask({ title: `options-${flow}`, description: 'd', creator: 't', role: 'human', flow });
      const initial = await store.readTask(task_id);
      expect(initial.publication_options).toEqual(publicationOptions(FOLD_MACHINE, { flow, status: initial.status! }));
      await store.append(task_id, { role: flow === 'full' || flow === 'design' ? 'architect' : 'executor',
        content_type: flow === 'full' || flow === 'design' ? 'design' : 'code_changes', payload });
      const full = await store.readTask(task_id);
      expect(full.status).not.toBe(initial.status);
      for (const reader of [store, new Store(root)]) for (const since of [1, 2, 999]) {
        const result = await reader.readTask(task_id, since);
        expect(result.publication_options).toEqual(full.publication_options);
        expect(result.publication_guidance).toEqual(full.publication_guidance);
        expect(result.publication_guidance?.basis_version).toBe(1);
        expect(result.publication_options).toEqual(publicationOptions(FOLD_MACHINE, { flow, status: result.status! }));
      }
      fsm.recordReads = 0; fsm.writeFileHits.length = 0;
      expect((await store.readTask(task_id, 999)).versions).toEqual([]);
      expect(fsm.recordReads).toBe(0);
      expect(fsm.writeFileHits).toEqual([]);
      await store.append(task_id, { role: 'human', content_type: 'decision', payload: { ...payload, decision: 'close' } });
      expect((await store.readTask(task_id, 999)).publication_options).toEqual(publicationOptions(FOLD_MACHINE, { flow, status: 'closed' }));
    }
    await store.append('project', { role: 'human', content_type: 'note', payload });
    expect(await store.readTask('project')).not.toHaveProperty('publication_options');
  });

  it('pairs status and options with one observed filename set during a coordinated concurrent append', async () => {
    const { FOLD_MACHINE: legacyMachine, publicationOptions } = await import('../../../src/hub/publication-protocol.js');
    const FOLD_MACHINE = { ...legacyMachine, rules: legacyMachine.rules.map(r => r.id === 'approve' ? { ...r, to: 'closed' } : r) };
    const store = new Store(root);
    const { task_id } = await store.createTask({ title: 'concurrent-options', description: 'd', creator: 't', role: 'human', flow: 'direct' });
    await store.readTask(task_id);
    const io = (store as unknown as { io: { taskDirNames(id: string): Promise<string[]> } }).io;
    const original = io.taskDirNames.bind(io);
    const observed = deferred(), release = deferred();
    let held = false;
    const spy = vi.spyOn(io, 'taskDirNames').mockImplementation(async id => {
      const names = await original(id);
      if (id === task_id && !held) { held = true; observed.resolve(); await release.promise; }
      return names;
    });
    const reading = store.readTask(task_id, 999);
    await observed.promise;
    try {
      await new Store(root).append(task_id, { role: 'executor', content_type: 'code_changes', payload });
    } finally { release.resolve(); }
    const before = await reading; spy.mockRestore();
    expect(before.status).toBe('implementing');
    expect(before.publication_guidance?.basis_version).toBe(0);
    expect(before.publication_options).toEqual(publicationOptions(FOLD_MACHINE, { flow: 'direct', status: 'implementing' }));
    const after = await store.readTask(task_id, 999);
    expect(after.status).toBe('reviewing');
    expect(after.publication_guidance?.basis_version).toBe(1);
    expect(after.publication_options).toEqual(publicationOptions(FOLD_MACHINE, { flow: 'direct', status: 'reviewing' }));
  });

  it('normalizes legacy missing flow and ignores stale meta status', async () => {
    const { FOLD_MACHINE: legacyMachine, publicationOptions } = await import('../../../src/hub/publication-protocol.js');
    const FOLD_MACHINE = { ...legacyMachine, rules: legacyMachine.rules.map(r => r.id === 'approve' ? { ...r, to: 'closed' } : r) };
    const store = new Store(root);
    const { task_id } = await store.createTask({ title: 'legacy-options', description: 'd', creator: 't', role: 'human' });
    const file = path.join(root, 'tasks', task_id, 'meta.json');
    const meta = JSON.parse(readFileSync(file, 'utf8'));
    delete meta.flow; meta.status = 'closed';
    writeFileSync(file, JSON.stringify(meta)); // isolated damaged/legacy fixture only
    const read = await store.readTask(task_id, 999);
    expect(read).toMatchObject({ status: 'designing', flow: 'full', publication_options: publicationOptions(FOLD_MACHINE, { status: 'designing' }) });
    expect(read.publication_guidance?.basis_version).toBe(0);
    expect(read.publication_guidance?.by_role.architect?.actions.some(a => a.phase === 'initial')).toBe(true);
  });
});

describe('publication guidance cache continuity', () => {
  it('retains full response obligations across independent writers, empty increments and output mutation', async () => {
    const writer = new Store(root), reader = new Store(root);
    const { task_id } = await writer.createTask({ title: 'relation-cache', description: 'd', creator: 't', role: 'human', flow: 'full' });
    const records: import('../../../src/hub/store.js').AppendInput[] = [
      { role: 'architect', content_type: 'design', payload },
      { role: 'executor', content_type: 'code_changes', payload },
      { role: 'reviewer', content_type: 'review', payload: { ...payload, verdict: 'fail_design', ref_version: 2 } },
      { role: 'architect', content_type: 'design', payload: { ...payload, ref_version: 3 } },
      { role: 'executor', content_type: 'revision', payload: { ...payload, ref_version: 3 } },
    ];
    for (let i = 0; i < records.length; i++) {
      await writer.append(task_id, records[i]!);
      fsm.recordReads = 0;
      const increment = await reader.readTask(task_id, 999);
      expect(fsm.recordReads).toBe(1);
      const cold = await new Store(root).readTask(task_id, 999);
      expect(increment.publication_guidance).toEqual(cold.publication_guidance);
      expect(increment.publication_guidance?.basis_version).toBe(i + 1);
      fsm.recordReads = 0;
      await reader.readTask(task_id, 999);
      expect(fsm.recordReads).toBe(0);
    }
    const original = (await reader.readTask(task_id, 999)).publication_guidance!;
    const changed = (await reader.readTask(task_id, 999)).publication_guidance!;
    changed.by_role.executor!.actions.length = 0;
    changed.field_definitions['payload.summary'] = { ...changed.field_definitions['payload.summary']!, meaning: 'polluted' };
    expect((await reader.readTask(task_id, 999)).publication_guidance).toEqual(original);
  });

  it('invalidates recovered relations through the same recovery token as the fold', async () => {
    const writer = new Store(root);
    const { task_id } = await writer.createTask({ title: 'relation-recovery', description: 'd', creator: 't', role: 'human', flow: 'direct' });
    await writer.append(task_id, { role: 'executor', content_type: 'code_changes', payload });
    await writer.append(task_id, { role: 'reviewer', content_type: 'review', payload: { ...payload, verdict: 'fail_code', ref_version: 1 } });
    const expected = (await writer.readTask(task_id)).publication_guidance;
    const source = recordPath(task_id, 2, 'review');
    const snapshot = path.join(tmp, 'trusted-record.json');
    writeFileSync(snapshot, readFileSync(source));
    writeFileSync(source, '{broken'); // isolated recovery fixture
    const repair = new Store(root);
    await expect(repair.readTask(task_id, 999)).rejects.toThrow();
    await repair.recoverRecord(task_id, { record_file: 'v002.review.json', from_path: snapshot });
    expect((await writer.readTask(task_id, 999)).publication_guidance).toEqual(expected);
    expect((await repair.readTask(task_id, 999)).publication_guidance).toEqual(expected);
    fsm.recordReads = 0;
    await repair.readTask(task_id, 999);
    expect(fsm.recordReads).toBe(0);
  });

  it('pairs relations with the returned fold even when the same Store advances its task cache during an await', async () => {
    const store = new Store(root);
    const { task_id } = await store.createTask({ title: 'same-store-observation', description: 'd', creator: 't', role: 'human', flow: 'direct' });
    const cache = (store as unknown as { foldCache: import('../../../src/hub/store/fold-cache.js').FoldCache }).foldCache;
    const original = cache.foldCursorFor.bind(cache);
    const observed = deferred(), release = deferred();
    let held = false;
    const spy = vi.spyOn(cache, 'foldCursorFor').mockImplementation(async (...args) => {
      const cursor = await original(...args);
      if (!held) { held = true; observed.resolve(); await release.promise; }
      return cursor;
    });
    const reading = store.readTask(task_id, 999);
    await observed.promise;
    try { await store.append(task_id, { role: 'executor', content_type: 'code_changes', payload }); }
    finally { release.resolve(); }
    const before = await reading;
    spy.mockRestore();
    expect(before.status).toBe('implementing');
    expect(before.publication_guidance?.basis_version).toBe(0);
    expect(before.publication_guidance?.by_role.executor?.actions.some(a => a.phase === 'initial')).toBe(true);
    const after = await store.readTask(task_id, 999);
    expect(after.status).toBe('reviewing');
    expect(after.publication_guidance?.basis_version).toBe(1);
  });

  it('reports projection failure as unavailable without breaking append, fold or explicit publication options', async () => {
    const relations = await import('../../../src/hub/record-relations.js');
    const store = new Store(root);
    const { task_id } = await store.createTask({ title: 'projection-failure', description: 'd', creator: 't', role: 'human', flow: 'direct' });
    const spy = vi.spyOn(relations, 'projectRecordRelations').mockImplementationOnce(() => { throw new Error('controlled projection failure'); });
    try {
      expect(await store.append(task_id, { role: 'executor', content_type: 'code_changes', payload })).toMatchObject({ version: 1, status: 'reviewing', needs_attention: false });
      const result = await store.readTask(task_id, 999);
      expect(result.status).toBe('reviewing');
      expect(result.publication_options?.reviewer!.length).toBeGreaterThan(0);
      expect(result.publication_guidance).toMatchObject({ quality: 'unavailable', basis_version: 1, by_role: {}, diagnostics: expect.arrayContaining([expect.objectContaining({ code: 'PROJECTION_UNAVAILABLE', explanation: expect.stringContaining('controlled projection failure') })]) });
    } finally { spy.mockRestore(); }
    expect((await new Store(root).readTask(task_id, 999)).publication_guidance?.quality).toBe('complete');
  });
});

it('changes the real matcher and read options under one target mutation while runtime skill bytes and hashes stay fixed', async () => {
  const protocol = await import('../../../src/hub/publication-protocol.js');
  const { matchFoldRuleIn } = await import('../../../src/hub/fold-rules.js');
  const readSkills = (): Record<string, Buffer> => Object.fromEntries(['architect', 'executor', 'reviewer'].map(role =>
    [`${role}.md`, readFileSync(roleSkillPath(role))]));
  const skills = readSkills();
  const hashes = (files: Record<string, Buffer>) => Object.fromEntries(['architect', 'executor', 'reviewer'].map(role =>
    [role, createHash('sha256').update(files[`${role}.md`]!).digest('hex')]));
  const beforeHashes = hashes(skills);
  const store = new Store(root);
  const { task_id } = await store.createTask({ title: 'rule-copy-read', description: 'd', creator: 't', role: 'human', flow: 'direct' });
  const before = JSON.stringify((await store.readTask(task_id)).publication_options);
  const stateBefore = JSON.stringify(await store.snapshotTasks());
  const machine = structuredClone(protocol.FOLD_MACHINE);
  Object.assign(machine.rules.find(row => row.id === 'code-review')!, { to: 'pending_approval' });
  const probe: ContextRecord = { task_id, version: 1, timestamp: '', role: 'executor', content_type: 'code_changes', payload };
  const position = { flow: 'direct', status: 'implementing' } as const;
  expect(matchFoldRuleIn(protocol.FOLD_MACHINE.rules, position.status, probe, position.flow)?.to).toBe('reviewing');
  expect(matchFoldRuleIn(machine.rules, position.status, probe, position.flow)?.to).toBe('pending_approval');
  expect(protocol.classifyRecord(protocol.FOLD_MACHINE, position, probe).effect.next_status).toBe('reviewing');
  expect(protocol.classifyRecord(machine, position, probe).effect.next_status).toBe('pending_approval');
  const original = protocol.publicationOptions;
  const spy = vi.spyOn(protocol, 'publicationOptions').mockImplementation((_production, p) => original(machine, p));
  try {
    const read = JSON.parse(JSON.stringify(await store.readTask(task_id, 999)));
    expect(read.publication_options).toEqual(original(machine, { flow: 'direct', status: 'implementing' }));
    expect(JSON.stringify(read.publication_options)).not.toBe(before);
    expect(read.publication_options.executor.find((o: { rule_id: string }) => o.rule_id === 'code-review').effect.next_status).toBe('pending_approval');
    // Read the runtime files after the injected read consumes the changed machine.
    const after = readSkills();
    for (const role of ['architect', 'executor', 'reviewer']) expect(after[`${role}.md`]!.equals(skills[`${role}.md`]!)).toBe(true);
    expect(hashes(after)).toEqual(beforeHashes);
    expect(JSON.stringify(await store.snapshotTasks())).toBe(stateBefore);
  } finally { spy.mockRestore(); }
});


it('deduplicates cold object validation per digest, probes warm objects, and retains the record cache', async () => {
  const writer = new Store(root);
  const input = { description: 'scope', creator: 'test', role: 'human' };
  const a = await writer.createTask({ ...input, title: 'a' });
  await writer.createTask({ ...input, title: 'b' });
  const c = await writer.createTask({ ...input, title: 'c', flow: 'solo' });
  const reader = new Store(root);
  fsm.blobReads = fsm.blobProbes = fsm.metaReads = fsm.recordReads = 0;
  await reader.snapshotTasks();
  expect([fsm.metaReads, fsm.blobReads, fsm.blobProbes, fsm.recordReads]).toEqual([3, 2, 2, 0]);
  fsm.blobReads = fsm.blobProbes = fsm.metaReads = fsm.recordReads = 0;
  const before = await reader.snapshotTasks();
  expect([fsm.metaReads, fsm.blobReads, fsm.blobProbes, fsm.recordReads]).toEqual([3, 0, 2, 0]);
  externalRecord(a.task_id, 1);
  fsm.blobReads = fsm.blobProbes = fsm.metaReads = fsm.recordReads = 0;
  const after = await reader.snapshotTasks();
  expect([fsm.metaReads, fsm.blobReads, fsm.blobProbes, fsm.recordReads]).toEqual([3, 0, 2, 1]);
  expect(after.tasks.filter(t => t.task_id !== a.task_id)).toEqual(before.tasks.filter(t => t.task_id !== a.task_id));
  const object = path.join(root, 'workflow-snapshots', 'sha256', `${a.workflow_digest}.json`);
  const original = readFileSync(object);
  writeFileSync(object, '{broken');
  fsm.blobReads = fsm.blobProbes = 0;
  const damaged = await reader.snapshotTasks();
  expect(damaged.degraded).toEqual(['a', 'b']);
  expect(damaged.tasks.map(t => t.task_id)).toEqual([c.task_id]);
  expect([fsm.blobReads, fsm.blobProbes]).toEqual([1, 2]);
  writeFileSync(object, original);
  expect((await reader.snapshotTasks()).degraded).toEqual([]);
});


it('accounts exact cold/warm read bytes, shared digests and malformed blobs per request', async () => {
  const writer = new Store(root);
  const input = { description: 'scope', creator: 'test', role: 'human' };
  const a = await writer.createTask({ ...input, title: 'a' });
  await writer.createTask({ ...input, title: 'b' });
  externalRecord(a.task_id, 1);
  const reader = new Store(root);
  fsm.metaReads = fsm.blobReads = fsm.recordReads = 0;
  const ordinary = await new Store(root).snapshotTaskState();
  const ordinaryReads = [fsm.metaReads, fsm.blobReads, fsm.recordReads];
  fsm.metaReads = fsm.blobReads = fsm.recordReads = 0;
  const cold = new RequestMetrics();
  expect(await reader.snapshotTaskState(cold)).toEqual(ordinary);
  expect([fsm.metaReads, fsm.blobReads, fsm.recordReads]).toEqual(ordinaryReads);
  const metaBytes = ['a', 'b'].reduce((n, id) => n + readFileSync(path.join(root, 'tasks', id, 'meta.json')).length, 0);
  const object = path.join(root, 'workflow-snapshots', 'sha256', `${a.workflow_digest}.json`);
  expect(cold.values).toMatchObject({ tasks_discovered: 2, project_discovered: 0,
    ref_tasks: 2, inline_tasks: 0, distinct_workflow_digests: 1, task_dir_scans: 2,
    meta_files_read: 2, meta_bytes_read: metaBytes, snapshot_files_read: 1,
    snapshot_bytes_read: readFileSync(object).length, record_files_read: 1,
    record_bytes_read: readFileSync(recordPath('a', 1)).length, snapshot_cache_hits: 1 });
  const warm = new RequestMetrics();
  await reader.snapshotTaskState(warm);
  expect(warm.values).toMatchObject({ meta_files_read: 2, meta_bytes_read: metaBytes,
    snapshot_files_read: 0, snapshot_bytes_read: 0, record_files_read: 0, record_bytes_read: 0, snapshot_cache_hits: 2 });
  writeFileSync(object, Buffer.from([0xff, 0xfe]));
  const broken = new RequestMetrics();
  expect((await reader.snapshotTaskState(broken)).degraded).toEqual(['a', 'b']);
  expect(broken.values).toMatchObject({ tasks_discovered: 2, ref_tasks: 2,
    snapshot_files_read: 1, snapshot_bytes_read: 2, snapshot_cache_hits: 1 });
});

it('attributes an in-flight shared blob to its physical reader without counting concurrent writes', async () => {
  const writer = new Store(root);
  await writer.createTask({ title: 'a', description: 'scope', creator: 'test', role: 'human' });
  const reader = new Store(root);
  const gate = deferred(), entered = deferred();
  fsm.blobGate = () => { entered.resolve(); return gate.promise; };
  const a = new RequestMetrics(), b = new RequestMetrics();
  const first = reader.snapshotTaskState(a);
  await entered.promise;
  const second = reader.snapshotTaskState(b);
  try {
    await vi.waitFor(() => expect(b.values.snapshot_cache_hits).toBe(1));
    // Same Store, no RequestMetrics: this append's meta/record reads cannot leak.
    const append = reader.append('a', { role: 'human', content_type: 'note', payload });
    gate.resolve();
    await Promise.all([first, second, append]);
    expect(a.values.snapshot_files_read).toBe(1);
    expect(b.values.snapshot_files_read).toBe(0);
    expect(a.values.snapshot_bytes_read).toBeGreaterThan(0);
    expect(b.values.snapshot_bytes_read).toBe(0);
    expect(a.values.meta_files_read).toBe(1);
    expect(b.values.meta_files_read).toBe(1);
  } finally { gate.resolve(); await Promise.allSettled([first, second]); }
});

it('counts malformed metadata, recovery material and prune audit bytes without extra reads', async () => {
  const writer = new Store(root);
  await writer.createTask({ title: 'a', description: 'scope', creator: 'test', role: 'human' });
  externalRecord('a', 1);
  const original = recordPath('a', 1);
  const trusted = path.join(tmp, 'trusted.json');
  writeFileSync(trusted, readFileSync(original));
  writeFileSync(original, 'broken');
  await writer.recoverRecord('a', { record_file: 'v001.note.json', from_path: trusted });
  await writer.createTask({ title: 'bad', description: 'scope', creator: 'test', role: 'human' });
  writeFileSync(path.join(root, 'tasks', 'bad', 'meta.json'), Buffer.from([0xff]));
  const audit = '{"task_id":"gone","prune_id":"audit"}\n';
  writeFileSync(path.join(root, 'tasks', '.pruned.jsonl'), audit);
  const metrics = new RequestMetrics();
  const result = await new Store(root).snapshotTaskState(metrics);
  expect(result.degraded).toEqual(['bad']);
  expect(result.tasks.map(t => t.task_id)).toEqual(['a']);
  const recovery = readFileSync(path.join(root, 'tasks', 'a', 'recovery.jsonl'));
  const copyName = JSON.parse(recovery.toString().trim()).recovered_file;
  expect(metrics.values).toMatchObject({ tasks_discovered: 2, meta_files_read: 2,
    record_files_read: 1, record_bytes_read: 6, audit_bytes_read: Buffer.byteLength(audit),
    recovery_bytes_read: recovery.length + readFileSync(path.join(root, 'tasks', 'a', copyName)).length });
});


it('counts inline and ref carriers in a mixed tree, including missing metadata discovery', async () => {
  const writer = new Store(root);
  const input = { description: 'scope', creator: 'test', role: 'human' };
  await writer.createTask({ ...input, title: 'inline' });
  await writer.relocateSnapshots({ to: 'inline', task_id: 'inline' });
  await writer.createTask({ ...input, title: 'ref' });
  await writer.createTask({ ...input, title: 'missing' });
  // Test-only damage to a disposable fixture; no production records touched.
  const { unlinkSync } = await import('node:fs');
  unlinkSync(path.join(root, 'tasks', 'missing', 'meta.json'));
  const metrics = new RequestMetrics();
  expect((await new Store(root).snapshotTaskState(metrics)).degraded).toEqual(['missing']);
  expect(metrics.values).toMatchObject({ tasks_discovered: 3, inline_tasks: 1, ref_tasks: 1,
    distinct_workflow_digests: 1, meta_files_read: 2, snapshot_files_read: 1, task_dir_scans: 2 });
});
