import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Store } from '../../../src/hub/store.js';
import { RecordIO } from '../../../src/hub/store/record-io.js';
import { startServer, type RunningServer } from '../../../src/app/server.js';
import { hubRead, hubReadView, HubSession } from '../../../src/core/hub-client.js';
import { selectTurnView } from '../../../src/hub/read-view.js';
import { initialRelations, projectRecordRelations } from '../../../src/hub/record-relations.js';
import { snapshotCatalog } from '../../../src/hub/workflow-snapshot.js';
import { checkedWorkflow } from '../../../src/protocol/workflow-consumption.js';
import type { ReadViewRequest, TaskReadSnapshot } from '../../../src/protocol/read-view.js';
import { parseArgs } from '../../../src/core/cli/args.js';

const exec = promisify(execFile);
async function callHubTool(url: string, name: string, args: Record<string, unknown>) {
  const session = new HubSession(url);
  try { return await session.call(name, args); } finally { await session.close(); }
}
let dir: string, root: string, store: Store, server: RunningServer, id: string;
beforeEach(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'tut-online-view-')); root = path.join(dir, '.context-hub');
  store = new Store(root);
  id = (await store.createTask({ title: 'online view', description: 'Full requirement\nSecond paragraph\n\nFinal closing condition.', creator: 'test', role: 'human', flow: 'direct' })).task_id;
  await store.append(id, { role: 'human', content_type: 'note', payload: { summary: 'human constraint', body: 'Original human text' } });
  await store.append(id, { role: 'executor', content_type: 'code_changes', payload: { summary: 'delivery', body: 'Original delivery\nFull second line', extension: { raw: [null, 1] } } });
  await store.append(id, { role: 'reviewer', content_type: 'review', payload: { summary: 'review', body: 'Original return reason', verdict: 'fail_code', ref_version: 2 } });
  server = await startServer({ root, port: 0 });
});
afterEach(async () => { vi.restoreAllMocks(); await server?.close(); rmSync(dir, { recursive: true, force: true }); });
function cli(args: string[]) {
  return exec(process.execPath, [path.resolve('dist/cli.js'), 'read', ...args, '--url', server.url], {
    cwd: dir, env: { ...process.env, TUT_HUB_ROOT: dir, TUT_PROJECT_ROOT: dir, TUT_USER_CONFIG_DIR: dir }, maxBuffer: 8 * 1024 * 1024,
  });
}
async function http(view: unknown, since?: number) {
  const query = new URLSearchParams({ view: JSON.stringify(view), ...(since === undefined ? {} : { since_version: String(since) }) });
  const response = await fetch(`${server.url}/tasks/${id}/versions?${query}`);
  return { status: response.status, body: await response.json() };
}

describe('online read views', () => {
  it('uses identical snapshots and read-view output through Store, HTTP, MCP and built CLI', async () => {
    const request = { kind: 'turn', position: 'revising' } as const;
    const full = await store.readTask(id), before = structuredClone(full);
    const actual = await store.readTask(id, undefined, request);
    const compiled = snapshotCatalog(full.workflow_snapshot!);
    const relations = projectRecordRelations(compiled, initialRelations(compiled, full.flow!), full.versions);
    const offline = selectTurnView({ scope: 'task', snapshot: full as TaskReadSnapshot, position: request.position,
      relations, publication_guidance: full.publication_guidance! });
    expect(actual).toEqual({ ...offline, workflow_protocol_version: 1, workflow_digest: full.workflow_digest, state_properties: full.state_properties });
    expect((await http(request)).body).toEqual(actual);
    expect(await callHubTool(server.url, 'context.read', { task_id: id, view: request })).toEqual(actual);
    expect(await hubReadView(server.url, id, request)).toEqual(actual);
    expect(JSON.parse((await cli([id, '--view', 'turn', '--position', request.position, '--json'])).stdout)).toEqual(actual);
    const text = (await cli([id, '--view', 'turn', '--position', request.position])).stdout;
    expect(text).toContain(full.description);
    for (const record of actual.versions) expect(text).toContain(record.payload.body);
    for (const row of actual.record_index) expect(text).toContain(JSON.stringify(row));
    expect(full).toEqual(before);
    expect(await store.readTask(id)).toEqual(before);
    expect(await hubRead(server.url, id)).toEqual(before);
    expect(await (await fetch(`${server.url}/tasks/${id}/versions?since_version=2`)).json()).toEqual(before);
    expect((await hubRead(server.url, id, 2)).versions).toEqual(full.versions.slice(1));
    expect(await new Store(root).readTask(id, undefined, request)).toEqual(actual);
    checkedWorkflow(actual);
  }, 15000);

  it('keeps project entirely indexed and retrieves deduplicated sorted original records', async () => {
    for (const role of ['human', 'reviewer']) await store.append('project', { role, content_type: 'note', payload: { summary: role, body: `${role} original project body`, ref_version: 1 } });
    const full = await store.readTask('project');
    const projected = await hubReadView(server.url, 'project', { kind: 'turn' });
    expect(projected.versions).toEqual([]);
    expect(projected.record_index).toHaveLength(full.versions.length);
    expect(projected).not.toHaveProperty('workflow_snapshot');
    expect(projected).not.toHaveProperty('status');
    expect(projected).not.toHaveProperty('publication_guidance');
    expect(projected).toMatchObject(selectTurnView({ scope: 'project', snapshot: full, publication_guidance: full.publication_guidance! }));
    expect((await cli(['project', '--view', 'turn'])).stdout).not.toContain('original project body');
    const exact = await hubReadView(server.url, 'project', { kind: 'records', versions: [2, 1, 2] });
    expect(exact.versions).toEqual(full.versions);
    expect(JSON.parse((await cli(['project', '--versions', '2,1,2', '--json'])).stdout)).toEqual(exact);
    const records = await store.readTask(id, undefined, { kind: 'records', versions: [3, 2, 3] });
    expect(records.versions).toEqual((await store.readTask(id)).versions.slice(1));
    expect(records.record_index).toHaveLength(3);
    expect(records).not.toHaveProperty('publication_guidance');
  }, 15000);

  it.each([
    [{ kind: 'turn' }, undefined, 'VALIDATION_ERROR', 'POSITION_REQUIRED'],
    [{ kind: 'turn', position: 'unknown' }, undefined, 'READ_VIEW_NOT_FOUND', 'POSITION_NOT_FOUND'],
    [{ kind: 'turn', position: 'pending_approval' }, undefined, 'READ_VIEW_NOT_FOUND', 'POSITION_NOT_FOUND'],
    [{ kind: 'records', versions: [999] }, undefined, 'READ_VIEW_NOT_FOUND', 'VERSION_NOT_FOUND'],
    [{ kind: 'records', versions: [0] }, undefined, 'VALIDATION_ERROR', 'INVALID_VERSIONS'],
    [{ kind: 'turn', position: 'revising' }, 1, 'VALIDATION_ERROR', 'VIEW_WITH_SINCE_VERSION'],
  ] as const)('rejects invalid/locating request %j without partial output', async (request, since, code, reason) => {
    await expect(store.readTask(id, since, request as unknown as ReadViewRequest)).rejects.toMatchObject({ code, reason });
    const response = await http(request, since);
    expect(response.body).toMatchObject({ code, reason });
    expect(response.body).not.toHaveProperty('versions');
    // The SDK envelope handles malformed numeric arrays before the Store.
    if (reason !== 'INVALID_VERSIONS') await expect(callHubTool(server.url, 'context.read', {
      task_id: id, view: request, ...(since === undefined ? {} : { since_version: since }),
    })).rejects.toMatchObject({ code });
  });

  it('rejects project positions and retains ambiguous audit rows with honest gaps', async () => {
    await expect(store.readTask('project', undefined, { kind: 'turn', position: 'revising' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR', reason: 'PROJECT_POSITION' });
    const original = RecordIO.prototype.readNamedRecordsPaired;
    vi.spyOn(RecordIO.prototype, 'readNamedRecordsPaired').mockImplementation(async function(this: RecordIO, task, names) {
      const pairs = await original.call(this, task, names);
      return pairs.map(pair => pair.record.version === 2 ? { ...pair, record: { ...pair.record, version: 1 } } : pair);
    });
    const cold = new Store(root);
    const turn = await cold.readTask(id, undefined, { kind: 'turn', position: 'revising' });
    expect(turn.record_index.filter(row => row.version === 1)).toHaveLength(2);
    expect(turn.record_index.filter(row => row.version === 1).every(row => row.ambiguous)).toBe(true);
    expect(turn.needs_context).toContainEqual({ code: 'AMBIGUOUS_VERSION', versions: [1] });
    await expect(cold.readTask(id, undefined, { kind: 'records', versions: [1] })).rejects.toMatchObject({ code: 'READ_VIEW_AMBIGUOUS' });
  });

  it('keeps each concurrent read at one complete basis while append advances', async () => {
    const append = async () => {
      for (let n = 0; n < 12; n++) await store.append(id, { role: 'human', content_type: 'note', payload: { summary: `constraint ${n}`, body: `original ${n}` } });
    };
    const reads = async () => {
      for (let n = 0; n < 12; n++) {
        const view = await store.readTask(id, undefined, { kind: 'turn', position: 'revising' });
        expect(view.read_view.basis_version).toBe(view.publication_guidance_view.basis_version);
        expect(view.record_index.map(row => row.version)).toEqual(Array.from({ length: view.read_view.basis_version }, (_, i) => i + 1));
        expect(view.versions.filter(r => r.role === 'human')).toHaveLength(view.read_view.basis_version - 2);
      }
    };
    await Promise.all([append(), reads(), reads()]);
  });

  it('reduces bridge verification bytes while retaining the exact workflow fence', async () => {
    const full = await store.readTask(id);
    const lean = await store.readTask(id, undefined, { kind: 'records', versions: [] });
    expect(lean.versions).toEqual([]);
    expect(checkedWorkflow(lean, full.workflow_digest)).toEqual(checkedWorkflow(full));
    expect(() => checkedWorkflow({ ...lean, workflow_digest: 'bad' })).toThrow('digest mismatch');
    expect(() => checkedWorkflow(lean, 'changed')).toThrow('digest mismatch');
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
    expect(bytes(lean)).toBeLessThan(bytes(full));
    console.log(`bridge verification bytes: full=${bytes(full)} records-empty=${bytes(lean)}`);
  });

  it('refuses a Hub that silently ignores the requested view', async () => {
    const original = Store.prototype.readTask;
    vi.spyOn(Store.prototype, 'readTask').mockImplementation(async function(this: Store, taskId: string) {
      return original.call(this, taskId);
    });
    await expect(hubReadView(server.url, id, { kind: 'turn', position: 'revising' })).rejects.toMatchObject({ code: 'READ_VIEW_UNAVAILABLE' });
  });

  it.each([
    ['x', '--view', 'turn'], ['project', '--view', 'turn', '--position', 'x'],
    ['x', '--versions', '1', '--since-version', '1'], ['x', '--view', 'turn', '--position', 'x', '--versions', '1'],
    ['x', '--position', 'x'], ['x', '--versions', '1,,2'], ['x', '--versions', '-1'],
  ])('rejects conflicting CLI arguments %j before requests', (...args) => {
    expect(parseArgs(['read', ...args])).toHaveProperty('command', 'usage');
  });
});
