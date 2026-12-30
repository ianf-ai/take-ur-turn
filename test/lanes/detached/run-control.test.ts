import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, closeSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunStore, complete, probe, validateMeta, type RunMeta } from '../../../src/core/run/store.js';
import { stopRun, attachRun } from '../../../src/core/run/control-posix.js';
import { StopController } from '../../../src/core/run/stop-controller.js';
import { CONTROL_PROTOCOL, STOP_SCOPE, type RootExit } from '../../../src/core/run/protocol.js';
import { Writable } from 'node:stream';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { reevaluateStop } from '../../../src/core/run/stop-reevaluation.js';
import { HeadlessRuntime } from '../../../src/standalone/launcher-detached/runtime.js';

// These are injected POSIX-controller tests: no real process is signaled.
// Select that contract explicitly even on Windows; native Windows controller
// and transport coverage lives in windows-control/windows-native.test.ts.
const hostPlatform = process.platform;
const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeEach(() => { if (hostPlatform === 'win32') Object.defineProperty(process, 'platform', { value: 'linux' }); });
afterEach(() => { Object.defineProperty(process, 'platform', platformDescriptor); });
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
async function fixture(request = true) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'run-control-')); roots.push(root);
  const store = new RunStore(root); const id = store.create(); closeSync(store.openLog(id, true)); // no command process in these injected tests
  const at = new Date().toISOString();
  const meta: RunMeta = { run_id: id, pid: 900001, pgid: 900001, supervisor_pid: 900002, cwd: root, argv: ['fake'], status: request ? 'stopped' : 'running', started_at: at, extra: 'retained', control_protocol: CONTROL_PROTOCOL,
    ...(request ? { stopped_at: at, stopped_by: 'fixture', stop_request: { id: 'a'.repeat(32), requested_at: at, requested_by: 'fixture', phase: 'requested', signals: [] } } : {}) };
  await store.initialize(id, meta); return { store, id, meta };
}
function environment(f: Awaited<ReturnType<typeof fixture>>) {
  let time = 0; let group: boolean | null = true; let exit: RootExit | undefined;
  const calls: { target: number; signal: string; time: number }[] = [];
  const kill = vi.fn((target: number, signal: string | number = 0) => {
    if (signal === 0) {
      if (group === null) throw Object.assign(new Error('permission'), { code: 'EPERM' });
      if (!group) throw Object.assign(new Error('absent'), { code: 'ESRCH' });
    } else {
      expect(f.store.read(f.id).stop_request!.signals.at(-1)?.delivery).toBe('uncertain');
      calls.push({ target, signal: String(signal), time });
    }
    return true as const;
  });
  const controller = new StopController(f.store, f.meta, () => exit, { kill, now: () => time });
  return { controller, calls, kill, advance: (ms: number) => { time += ms; }, setGroup: (g: boolean | null) => { group = g; }, setExit: (e: RootExit) => { exit = e; } };
}
it('only signals the root INT, then group TERM/KILL after separate full budgets; final persistence defines completion', async () => {
  const f = await fixture(); const e = environment(f);
  await e.controller.step(); expect(e.calls).toEqual([{ target: 900001, signal: 'SIGINT', time: 0 }]);
  e.advance(4999); await e.controller.step(); expect(e.calls).toHaveLength(1);
  e.advance(1); await e.controller.step(); expect(e.calls[1]).toEqual({ target: -900001, signal: 'SIGTERM', time: 5000 });
  e.advance(4999); await e.controller.step(); expect(e.calls).toHaveLength(2);
  e.advance(1); await e.controller.step(); expect(e.calls[2]).toEqual({ target: -900001, signal: 'SIGKILL', time: 10000 });
  e.setExit({ code: null, signal: 'SIGKILL' }); e.setGroup(false); await e.controller.step();
  expect(f.store.read(f.id)).toMatchObject({ extra: 'retained', ended_at: expect.any(String), exit_signal: 'SIGKILL', stop_request: { phase: 'completed', result: { success: true, outcome: 'forced-kill', root_exited: true, group_alive: false, scope: STOP_SCOPE, descendants_check: 'not-performed' } } });
  await e.controller.step(); expect(e.calls).toHaveLength(3);
});
it('cooperative completion preserves actual exit and skips all group signals', async () => {
  const f = await fixture(); const e = environment(f); await e.controller.step();
  e.setExit({ code: 130, signal: null }); e.setGroup(false); await e.controller.step();
  expect(f.store.read(f.id).stop_request!.result).toMatchObject({ outcome: 'cooperative', success: true, exit_code: 130 });
  expect(e.calls).toHaveLength(1);
});
it('leader exits in cooperative grace but descendants retain the remaining cooperative time', async () => {
  const f = await fixture(); const e = environment(f); await e.controller.step();
  e.advance(10); e.setExit({ code: 2, signal: null }); await e.controller.step(); expect(e.calls).toHaveLength(1); expect(f.store.read(f.id).ended_at).toBeUndefined();
  e.advance(4989); await e.controller.step(); expect(e.calls).toHaveLength(1);
  e.setGroup(false); await e.controller.step(); expect(f.store.read(f.id).stop_request!.result!.outcome).toBe('cooperative');
});
it('already-exited leader never gets INT and goes directly to group TERM when descendants remain', async () => {
  const f = await fixture(); const e = environment(f); e.setExit({ code: 3, signal: null }); await e.controller.step();
  expect(e.calls).toEqual([{ target: -900001, signal: 'SIGTERM', time: 0 }]);
  expect(f.store.read(f.id).stop_request!.reason).toBe('leader-already-exited');
  e.setGroup(false); await e.controller.step(); expect(f.store.read(f.id).stop_request!.result!.outcome).toBe('forced-term');
});
it('the full KILL verification budget ends incomplete with a live group; code alone is never success', async () => {
  const f = await fixture(); const e = environment(f); await e.controller.step(); e.advance(5000); await e.controller.step(); e.advance(5000); await e.controller.step();
  e.setExit({ code: 0, signal: null }); e.advance(1999); await e.controller.step(); expect(f.store.read(f.id).stop_request!.result).toBeUndefined();
  e.advance(1); await e.controller.step(); expect(f.store.read(f.id).stop_request!.result).toMatchObject({ success: false, outcome: 'incomplete', group_alive: true }); expect(f.store.read(f.id).ended_at).toBeUndefined();
});
it('phase and intent write failures send no signal, syscall-record failure leaves uncertain evidence', async () => {
  for (const failedWrite of [1, 2, 3]) {
    const f = await fixture(); const e = environment(f); const update = f.store.updateMeta.bind(f.store); let n = 0;
    vi.spyOn(f.store, 'updateMeta').mockImplementation(async (id, fn) => { if (++n === failedWrite) throw new Error('disk failed'); return update(id, fn); });
    await expect(e.controller.step()).rejects.toThrow('disk failed');
    expect(e.calls).toHaveLength(failedWrite === 3 ? 1 : 0);
    if (failedWrite === 3) expect(f.store.read(f.id).stop_request!.signals[0]!.delivery).toBe('uncertain');
    await e.controller.fail(new Error('disk failed')); expect(f.store.read(f.id).stop_request!.result!.success).toBe(false);
  }
});
it('a failed final write cannot be observed as success; crashed control intents are never replayed', async () => {
  const f = await fixture(); const e = environment(f); await e.controller.step(); e.setExit({ code: 0, signal: null }); e.setGroup(false);
  const spy = vi.spyOn(f.store, 'updateMeta').mockRejectedValue(new Error('final write failed'));
  await expect(e.controller.step()).rejects.toThrow('final write failed'); expect(f.store.read(f.id).stop_request!.result).toBeUndefined();
  spy.mockRestore(); const recovered = environment(f); await recovered.controller.step();
  expect(recovered.calls).toHaveLength(0); expect(f.store.read(f.id).stop_request!.result!.success).toBe(false);
});
it('EPERM remains unknown; ESRCH never proves actual root exit and a failed signal is not success', async () => {
  const f = await fixture(); const e = environment(f); e.setGroup(null); await e.controller.step(); expect(e.calls).toHaveLength(0);
  expect(f.store.read(f.id).stop_request!.result).toMatchObject({ success: false, group_alive: null });
  const other = await fixture(); const gone = environment(other); gone.setGroup(false); await gone.controller.step(); gone.advance(5000); await gone.controller.step();
  expect(other.store.read(other.id).stop_request!.result).toMatchObject({ success: false, root_exited: false, group_alive: false });
  const third = await fixture(); const denied = environment(third); denied.kill.mockImplementation((_pid, signal = 0) => { if (signal !== 0) throw Object.assign(new Error('denied'), { code: 'EPERM' }); return true; });
  await expect(denied.controller.step()).rejects.toThrow('denied'); await denied.controller.fail(new Error('denied'));
  expect(third.store.read(third.id).stop_request!.signals[0]!.delivery).toBe('error');
});
it('identity changes cannot receive a signal or an acknowledgement from the original controller', async () => {
  const f = await fixture(); const e = environment(f); await f.store.updateMeta(f.id, m => ({ ...m, started_at: new Date(Date.now() - 10000).toISOString() }));
  await expect(e.controller.step()).rejects.toThrow('identity'); expect(e.calls).toHaveLength(0);
});
it('CLI initial and request write failures persist no request and cannot trigger any signal', async () => {
  for (const failure of [1, 2]) {
    const f = await fixture(false); const original = f.store.updateMeta.bind(f.store); let count = 0;
    vi.spyOn(f.store, 'updateMeta').mockImplementation((id, fn) => { if (++count === failure) return Promise.reject(new Error('IO denied')); return original(id, m => { const next = fn(m); return { ...next, identity_ack: next.identity_probe! }; }); });
    await expect(stopRun(f.store, f.id, { probe: () => true })).rejects.toThrow('IO denied');
    expect(f.store.read(f.id).stop_request).toBeUndefined(); expect(existsSync(f.store.lockPath(f.id, 'stop'))).toBe(false);
  }
});
it('stale supervisor cannot answer fresh nonce; unknown liveness cannot establish identity', async () => {
  const f = await fixture(false); let time = 0;
  await expect(stopRun(f.store, f.id, { probe: () => true, identityMs: 50, now: () => time, sleep: async ms => { time += ms; } })).rejects.toThrow('identity-unverified');
  expect(f.store.read(f.id).stop_request).toBeUndefined();
  await expect(stopRun(f.store, f.id, { probe: () => null })).rejects.toThrow('identity-unverified');
});
it('legacy active runs are untouched/unsupported, old terminal runs are read-only historical observations', async () => {
  const f = await fixture(false); await f.store.updateMeta(f.id, m => { const { control_protocol, ...legacy } = m; return legacy; });
  const bytes = readFileSync(path.join(f.store.directory(f.id), 'meta.json'), 'utf8');
  await expect(stopRun(f.store, f.id)).rejects.toThrow('legacy-control/unsupported'); expect(readFileSync(path.join(f.store.directory(f.id), 'meta.json'), 'utf8')).toBe(bytes);
  await f.store.updateMeta(f.id, m => ({ ...m, status: 'exited', ended_at: new Date().toISOString() }));
  const terminal = readFileSync(path.join(f.store.directory(f.id), 'meta.json'), 'utf8');
  expect((await stopRun(f.store, f.id)).result).toContain('historical'); expect(readFileSync(path.join(f.store.directory(f.id), 'meta.json'), 'utf8')).toBe(terminal);
});
it('pending requests wait for one result without resetting it; dead monitor or timeout cannot become success', async () => {
  const f = await fixture(); let time = 0;
  const before = readFileSync(path.join(f.store.directory(f.id), 'meta.json'), 'utf8');
  const result = await stopRun(f.store, f.id, { waitMs: 100, probe: () => true, now: () => time, sleep: async ms => { time += ms; } });
  expect(result).toMatchObject({ success: false, requested: false }); expect(result.result).toContain('not restarted');
  expect(readFileSync(path.join(f.store.directory(f.id), 'meta.json'), 'utf8')).toBe(before);
  expect((await stopRun(f.store, f.id, { probe: () => false })).result).toContain('supervisor lost');
});
it('normal exit racing request publication is observed without inventing a stop', async () => {
  const f = await fixture(false); const update = f.store.updateMeta.bind(f.store); let n = 0;
  vi.spyOn(f.store, 'updateMeta').mockImplementation((id, fn) => update(id, m => {
    const input: RunMeta = ++n === 2 ? { ...m, status: 'exited', ended_at: new Date().toISOString(), exit_code: 0 } : m;
    const next = fn(input); return { ...next, identity_ack: next.identity_probe! };
  }));
  expect(await stopRun(f.store, f.id, { probe: () => true })).toMatchObject({ success: true, requested: false }); expect(f.store.read(f.id).stopped_at).toBeUndefined();
});
it('new attach waits for monitor result, reports lost monitors instead of treating absent group as success', async () => {
  const f = await fixture(); const fd = f.store.openLog(f.id, true); closeSync(fd);
  const stream = new Writable({ write(_chunk, _encoding, done) { done(); } });
  await expect(attachRun(f.store, f.id, stream)).rejects.toThrow('supervisor lost');
});
it('reclaims only provably dead locks, with no changes to live/corrupt locks', async () => {
  const { store, id } = await fixture(false); const file = store.lockPath(id, 'meta');
  writeFileSync(file, JSON.stringify({ pid: 2147483647, token: 'dead' })); await store.updateMeta(id, m => ({ ...m, recovered: true })); expect(store.read(id).recovered).toBe(true);
  const live = JSON.stringify({ pid: process.pid, token: 'live' }); writeFileSync(file, live);
  await expect(store.lock(id, 'meta', 20)).rejects.toThrow('in-progress'); expect(readFileSync(file, 'utf8')).toBe(live);
  writeFileSync(file, '{broken'); await expect(store.lock(id, 'meta', 20)).rejects.toThrow('cannot verify'); expect(readFileSync(file, 'utf8')).toBe('{broken');
});

/** Match the incident: unknown seals the stop, then the root exits 105 ms
 * later and the supervisor commits terminal timestamps without changing it. */
async function sealedIncomplete(ended = true, rootExited = true) {
  const f = await fixture(); const e = environment(f);
  e.setGroup(null); await e.controller.step();
  await f.store.updateMeta(f.id, m => {
    const at = new Date(Date.parse(m.stop_request!.result!.completed_at) + 105).toISOString();
    return { ...m, ...(ended ? { ended_at: at } : {}), ...(rootExited ? { root_exited_at: at, exit_code: 0 } : {}) };
  });
  return f;
}
function archive(f: Awaited<ReturnType<typeof fixture>>) {
  const file = path.join(f.store.directory(f.id), 'meta.json');
  return { bytes: readFileSync(file, 'utf8'), ino: statSync(file).ino, mtime: statSync(file).mtimeMs };
}
it('re-evaluates a sealed unknown stop from later disk evidence and preserves the original result and request', async () => {
  const f = await sealedIncomplete(); const before = f.store.read(f.id);
  expect(before.stop_request!.result).toMatchObject({ success: false, root_exited: false, group_alive: null, error: 'process group liveness unknown' });
  expect(complete(before)).toBe(false);
  const alive = vi.fn(() => false);
  const stopped = await stopRun(f.store, f.id, { probe: alive });
  expect(stopped).toMatchObject({ success: true, requested: false, result: expect.stringContaining('reevaluated') });
  expect(alive.mock.calls).toEqual([[-before.pgid]]);
  const after = f.store.read(f.id);
  expect(after).toEqual({ ...before, stop_request: { ...before.stop_request!, reevaluation: {
    reevaluated_at: expect.any(String), reevaluated_by: expect.stringContaining(`:pid=${process.pid}`), group_alive: false,
    result_ref: { request_id: before.stop_request!.id, completed_at: before.stop_request!.result!.completed_at },
  } } });
  expect(after.stop_request!.result).toEqual(before.stop_request!.result);
  expect(complete(after)).toBe(true);
  const saved = archive(f); alive.mockClear();
  expect((await stopRun(f.store, f.id, { probe: alive })).success).toBe(true);
  expect(archive(f)).toEqual(saved); expect(alive).not.toHaveBeenCalled();
});
it.each([
  [false, true, false], [true, false, false], [true, true, null], [true, true, true],
] as const)('leaves sealed incomplete metadata untouched (ended=%s, root-exit=%s, group=%s)', async (ended, rootExited, group) => {
  const f = await sealedIncomplete(ended, rootExited); const before = archive(f);
  const alive = vi.fn(() => group);
  expect(await stopRun(f.store, f.id, { probe: alive })).toMatchObject({ success: false, requested: false });
  expect(archive(f)).toEqual(before); expect(complete(f.store.read(f.id))).toBe(false);
  expect(f.store.read(f.id).stop_request!.reevaluation).toBeUndefined();
  if (!ended || !rootExited) expect(alive).not.toHaveBeenCalled();
});
it('serializes concurrent re-evaluations and retains the first proof without repeating the probe', async () => {
  const f = await sealedIncomplete(); const before = f.store.read(f.id); const alive = vi.fn(() => false);
  const results = await Promise.all([stopRun(f.store, f.id, { probe: alive }), reevaluateStop(f.store, before, alive)]);
  expect(results[0].success).toBe(true); expect(complete(results[1])).toBe(true);
  expect(results[0].meta.stop_request).toEqual(results[1].stop_request);
  expect(alive).toHaveBeenCalledTimes(1);
  expect(f.store.read(f.id).stop_request!.result).toEqual(before.stop_request!.result);
});
it('rechecks exit evidence and run identity under lock before probing or appending a re-evaluation', async () => {
  const f = await sealedIncomplete(); const initial = f.store.read(f.id); const alive = vi.fn(() => false);
  await f.store.updateMeta(f.id, m => { const { ended_at, ...rest } = m; return rest; });
  const saved = archive(f);
  expect(complete(await reevaluateStop(f.store, initial, alive))).toBe(false);
  expect(archive(f)).toEqual(saved); expect(alive).not.toHaveBeenCalled();
  await f.store.updateMeta(f.id, m => ({ ...m, ended_at: initial.ended_at!, started_at: '2026-01-01T00:00:00Z' }));
  await expect(reevaluateStop(f.store, initial, alive)).rejects.toThrow('run identity changed');
  expect(alive).not.toHaveBeenCalled();
});
it('does not acknowledge an append that failed to persist and rejects re-evaluation proofs with mismatched references', async () => {
  const f = await sealedIncomplete(); const before = archive(f);
  const write = vi.spyOn(f.store, 'updateMeta').mockRejectedValueOnce(new Error('disk failed'));
  await expect(stopRun(f.store, f.id, { probe: () => false })).rejects.toThrow('disk failed');
  expect(archive(f)).toEqual(before); expect(complete(f.store.read(f.id))).toBe(false); write.mockRestore();
  const valid = (await stopRun(f.store, f.id, { probe: () => false })).meta;
  const proof = valid.stop_request!.reevaluation!;
  for (const reevaluation of [
    { ...proof, group_alive: null }, { ...proof, reevaluated_at: 'invalid' }, { ...proof, reevaluated_by: '' },
    { ...proof, result_ref: { ...proof.result_ref, request_id: 'b'.repeat(32) } },
    { ...proof, result_ref: { ...proof.result_ref, completed_at: '2026-01-01T00:00:00Z' } },
  ]) {
    const bad = { ...valid, stop_request: { ...valid.stop_request!, reevaluation } } as RunMeta;
    expect(complete(bad)).toBe(false); expect(() => validateMeta(bad, f.id)).toThrow('invalid stop reevaluation');
  }
  expect(complete({ ...valid, control_protocol: 'windows-console-v1' })).toBe(false);
  expect(complete({ ...valid, control_protocol: 'future-protocol' })).toBe(false);
});
it('releases the detached runtime seat only after the sealed run acquires re-evaluation evidence', async () => {
  const f = await sealedIncomplete();
  await f.store.updateMeta(f.id, m => ({ ...m, task_id: 'sealed-task', headless: {
    schema: 1, role: 'executor', attempt_id: crypto.randomUUID(), base_version: 0, trigger_version: 0,
    route: { agent: 'codex', args: [] }, route_source: 'task-cast', session_reason: 'fixture',
  } }));
  const runtime = new HeadlessRuntime(f.store.hubRoot, { read: async () => [], send: async () => {}, log: () => {} });
  runtime.restore(); expect(runtime.busy('sealed-task')).toBe(true);
  await runtime.observe(); expect(runtime.busy('sealed-task')).toBe(true);
  await stopRun(f.store, f.id, { probe: () => false });
  expect((await runtime.observe()).ended).toEqual(['sealed-task']); expect(runtime.busy('sealed-task')).toBe(false);
});
it.skipIf(hostPlatform === 'win32')('tut attach stays read-only and returns success only after the archived incomplete stop is re-evaluated', async () => {
  const f = await sealedIncomplete(); expect(probe(-f.meta.pgid)).toBe(false);
  const before = f.store.read(f.id).stop_request!.result;
  const tail = 'sealed stop log\nfinal tail🙂';
  const fd = f.store.openLog(f.id, true);
  try { writeFileSync(fd, tail); } finally { closeSync(fd); }
  const invoke = (command: 'attach' | 'stop') => promisify(execFile)(process.execPath, [path.resolve('dist/cli.js'), command, f.id], {
    cwd: f.store.hubRoot, env: { ...process.env, TUT_HUB_ROOT: f.store.hubRoot, TUT_HUB_URL: 'http://127.0.0.1:1' }, timeout: 5000,
  });
  const incomplete = archive(f);
  await expect(invoke('attach')).rejects.toMatchObject({ code: 1, stdout: tail,
    stderr: expect.stringContaining('stop incomplete: process group liveness unknown') });
  expect(archive(f)).toEqual(incomplete); expect(complete(f.store.read(f.id))).toBe(false);
  expect(readFileSync(f.store.logPath(f.id), 'utf8')).toBe(tail);
  expect((await invoke('stop')).stdout).toContain('reevaluated');
  expect(f.store.read(f.id).stop_request!.result).toEqual(before); expect(complete(f.store.read(f.id))).toBe(true);
  const saved = archive(f);
  expect(await invoke('attach')).toMatchObject({ stdout: tail, stderr: '' });
  expect(archive(f)).toEqual(saved); expect(f.store.read(f.id).stop_request!.result).toEqual(before);
  expect(readFileSync(f.store.logPath(f.id), 'utf8')).toBe(tail);
  await invoke('stop'); expect(archive(f)).toEqual(saved);
});
