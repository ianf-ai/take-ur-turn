import { roleSkillPath } from '../../../src/hub/role-catalog.js';
import { hostSkillFile } from '../../../src/hub/builtin-machine.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startServer, type RunningServer } from '../../../src/app/server.js';
import { hubCreate, hubPublish, hubRead, hubReadView } from '../../../src/core/hub-client.js';
import { custom, scenario } from '../../core/hub/workflow-fixtures.js';
import { seedPreSnapshotTasks } from '../../helpers/pre-snapshot-fixture.js';
import { Store } from '../../../src/hub/store.js';
import type { StateResponse } from '../../../src/core/notifier/shared-contracts.js';
const exec = promisify(execFile);
let tmp: string, root: string, running: RunningServer;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'tut-workflow-io-')); root = path.join(tmp, '.context-hub');
  await mkdir(path.join(tmp, 'client')); await mkdir(path.join(tmp, 'jobs'));
  const declaration = custom();
  for (const role of declaration.roles) { role.skill = `jobs/${role.id}.md`; await writeFile(path.join(tmp, role.skill), `${role.id} exact\r\nno final newline`); }
  await writeFile(path.join(tmp, 'workflow.json'), JSON.stringify(declaration));
  running = await startServer({ root, port: 0 });
});
afterEach(async () => { await running?.close(); await rm(tmp, { recursive: true, force: true }); });
const cli = (args: string[]) => exec(process.execPath, [path.resolve('dist/cli.js'), ...args, '--url', running.url], { cwd: path.join(tmp, 'client'), env: { ...process.env, TUT_HUB_ROOT: tmp } });

it('retains the completed backup result when the valid primary lags and a migrated task is archived', async () => {
  await running.close();
  const { originals } = await seedPreSnapshotTasks(root);
  const { RecordIO } = await import('../../../src/hub/store/record-io.js');
  const write = RecordIO.prototype.writeJson;
  const fault = vi.spyOn(RecordIO.prototype, 'writeJson').mockImplementation(async function (this: InstanceType<typeof RecordIO>, file, value) {
    if (file.endsWith('migration-audit.json') && (value as { batches: { result?: unknown }[] }).batches.some(batch => batch.result))
      throw new Error('primary result write denied');
    return write.call(this, file, value);
  });
  try { running = await startServer({ root, port: 0 }); }
  finally { fault.mockRestore(); }
  const primary = JSON.parse(await readFile(path.join(root, 'migration-audit.json'), 'utf8'));
  const backup = JSON.parse(await readFile(path.join(root, 'migration-audit.backup.json'), 'utf8'));
  expect(primary.batches[0].result).toBeUndefined();
  const result = backup.batches[0].result;
  expect(result.frozen).toHaveLength(5);
  const id = backup.batches[0].id;
  await hubPublish(running.url, { task_id: 'legacy-full', role: 'human', content_type: 'decision',
    payload: { summary: 'close fixture', body: 'Close isolated fixture before supported archival.', decision: 'close' } });
  const closedMeta = await readFile(path.join(root, 'tasks/legacy-full/meta.json'), 'utf8');
  const closedRecord = await readFile(path.join(root, 'tasks/legacy-full/v005.decision.json'), 'utf8');
  const archive = path.join(tmp, 'archive');
  const response = await fetch(`${running.url}/prune`, { method: 'POST', body: JSON.stringify({
    task_id: 'legacy-full', by: 'test', reason: 'archive isolated completed fixture', archive,
  }) });
  expect(response.status).toBe(200);
  expect(await readFile(path.join(archive, 'legacy-full/meta.reference.json'), 'utf8')).toBe(closedMeta);
  expect(await readFile(path.join(archive, 'legacy-full/v005.decision.json'), 'utf8')).toBe(closedRecord);
  await running.close();
  running = await startServer({ root, port: 0 });
  const audit = (await hubRead(running.url, 'project')).versions;
  expect(audit).toHaveLength(1);
  expect(audit[0]!.payload.summary).toBe('已自动迁移 5 个任务');
  expect(audit[0]!.payload.migration).toMatchObject({ id, frozen: result.frozen, failed: result.failed });
  const journal = await readFile(path.join(root, 'migration-audit.json'), 'utf8');
  await running.close();
  running = await startServer({ root, port: 0 });
  expect((await hubRead(running.url, 'project')).versions).toEqual(audit);
  expect(await readFile(path.join(root, 'migration-audit.json'), 'utf8')).toBe(journal);
  for (const [file, bytes] of originals) {
    const retained = file.startsWith(path.join(root, 'tasks', 'legacy-full') + path.sep)
      ? path.join(archive, 'legacy-full', path.basename(file)) : file;
    expect(await readFile(retained, 'utf8')).toBe(bytes);
  }
});

it('serves frozen tasks when the audit state cannot be preserved in a read-only root', async () => {
  await running.close();
  const store = new Store(root);
  const task = await store.createTask({ title: 'healthy frozen', description: 'scope', creator: 'human', role: 'human', flow: 'direct' });
  await store.append(task.task_id, { role: 'executor', content_type: 'code_changes', payload: { summary: 'fixture delivery', body: 'Isolated completed implementation.' } });
  const file = path.join(root, 'migration-audit.json');
  await writeFile(file, '{ corrupt audit state');
  const metaFile = path.join(root, 'tasks', task.task_id, 'meta.json');
  const recordFile = path.join(root, 'tasks', task.task_id, 'v001.code_changes.json');
  const meta = await readFile(metaFile, 'utf8'), record = await readFile(recordFile, 'utf8');
  const { RecordIO } = await import('../../../src/hub/store/record-io.js');
  const injected = process.platform === 'win32'
    ? vi.spyOn(RecordIO.prototype, 'preserveFile').mockRejectedValue(Object.assign(new Error('EACCES: root read-only'), { code: 'EACCES' })) : undefined;
  if (!injected) await chmod(root, 0o555);
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    running = await startServer({ root, port: 0 });
    const response = await fetch(`${running.url}/state?include=closed`);
    expect(response.status).toBe(200);
    const state = await response.json() as StateResponse;
    expect(state.degraded).toBeUndefined();
    expect(state.tasks).toMatchObject([{ task_id: task.task_id, status: 'reviewing' }]);
    expect((await hubRead(running.url, task.task_id)).status).toBe('reviewing');
    expect(stderr.mock.calls.flat().join('')).toContain('cannot recover migration audit state');
    expect(stderr.mock.calls.flat().join('')).toContain('EACCES');
    expect(await readFile(file, 'utf8')).toBe('{ corrupt audit state');
    expect(await readFile(metaFile, 'utf8')).toBe(meta);
    expect(await readFile(recordFile, 'utf8')).toBe(record);
  } finally {
    stderr.mockRestore(); injected?.mockRestore();
    if (!injected) await chmod(root, 0o755);
  }
});

it('keeps healthy tasks and online repair available when project audit storage fails, and recovers exactly one summary', async () => {
  await running.close();
  const { originals } = await seedPreSnapshotTasks(root);
  await mkdir(path.join(root, 'tasks/project'));
  await writeFile(path.join(root, 'tasks/project/meta.json'), '{ corrupt project metadata');
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    running = await startServer({ root, port: 0 });
    const state = await (await fetch(`${running.url}/state?include=closed`)).json() as StateResponse;
    expect(state.tasks).toHaveLength(5);
    expect(state.degraded).toEqual(['legacy-corrupt', 'project']);
    expect(stderr.mock.calls.flat().join('')).toContain('audit');
    expect(stderr.mock.calls.flat().join('')).toContain('pending in');
    const metaFile = path.join(root, 'tasks/legacy-full/meta.json');
    const meta = await readFile(metaFile, 'utf8');
    const repair = await fetch(`${running.url}/repair-meta`, { method: 'POST', body: JSON.stringify({ task_id: 'project' }) });
    expect(await repair.json()).toMatchObject({ task_id: 'project' });
    expect(repair.status).toBe(200);
    await running.close();
    running = await startServer({ root, port: 0 });
    const audit = (await hubRead(running.url, 'project')).versions;
    expect(audit).toHaveLength(1);
    expect(audit[0]!.payload.summary).toBe('已自动迁移 5 个任务');
    const journal = await readFile(path.join(root, 'migration-audit.json'), 'utf8');
    await running.close();
    running = await startServer({ root, port: 0 });
    expect((await hubRead(running.url, 'project')).versions).toEqual(audit);
    expect(await readFile(path.join(root, 'migration-audit.json'), 'utf8')).toBe(journal);
    expect(await readFile(metaFile, 'utf8')).toBe(meta);
    for (const [file, bytes] of originals) expect(await readFile(file, 'utf8')).toBe(bytes);
  } finally { stderr.mockRestore(); }
});

it.each(['before-result', 'after-append', 'corrupt-before-result', 'corrupt-after-append'])('recovers a migration interrupted %s without losing counts or duplicating the audit', async phase => {
  await running.close();
  const { originals } = await seedPreSnapshotTasks(root);
  const { RecordIO } = await import('../../../src/hub/store/record-io.js');
  const write = RecordIO.prototype.writeJson;
  const append = Store.prototype.append;
  const injected = phase.endsWith('before-result')
    ? vi.spyOn(RecordIO.prototype, 'writeJson').mockImplementation(async function (this: InstanceType<typeof RecordIO>, file, value) {
      if (file.endsWith('migration-audit.json') && (value as { batches: { result?: unknown }[] }).batches.some(batch => batch.result)) throw new Error('interrupted before final audit result');
      return write.call(this, file, value);
    })
    : vi.spyOn(Store.prototype, 'append').mockImplementation(async function (this: Store, id, input) {
      const landed = await append.call(this, id, input);
      if (id === 'project' && input.payload.migration) throw new Error('interrupted after audit landed');
      return landed;
    });
  try {
    running = await startServer({ root, port: 0 });
    expect(((await (await fetch(`${running.url}/state?include=closed`)).json()) as StateResponse).tasks).toHaveLength(5);
  } finally { injected.mockRestore(); }
  await running.close();
  if (phase.startsWith('corrupt-')) await writeFile(path.join(root, 'migration-audit.json'), '{ torn audit state');
  running = await startServer({ root, port: 0 });
  const audit = (await hubRead(running.url, 'project')).versions;
  expect(audit).toHaveLength(1);
  expect(audit[0]!.payload.summary).toBe('已自动迁移 5 个任务');
  await running.close();
  running = await startServer({ root, port: 0 });
  expect((await hubRead(running.url, 'project')).versions).toEqual(audit);
  for (const [file, bytes] of originals) expect(await readFile(file, 'utf8')).toBe(bytes);
});

it('refuses to expose unattempted legacy tasks when damaged audit state cannot be preserved', async () => {
  await running.close();
  const { originals } = await seedPreSnapshotTasks(root);
  const file = path.join(root, 'migration-audit.json');
  await writeFile(file, '{ torn audit state');
  const before = await readFile(path.join(root, 'tasks/legacy-full/meta.json'), 'utf8');
  const { RecordIO } = await import('../../../src/hub/store/record-io.js');
  const { MigrationAuditError } = await import('../../../src/hub/store/migration-audit.js');
  const preserve = vi.spyOn(RecordIO.prototype, 'preserveFile').mockRejectedValue(Object.assign(new Error('EACCES: preserve denied'), { code: 'EACCES' }));
  try {
    await expect(startServer({ root, port: 0 })).rejects.toBeInstanceOf(MigrationAuditError);
    expect(await readFile(file, 'utf8')).toBe('{ torn audit state');
    expect(await readFile(path.join(root, 'tasks/legacy-full/meta.json'), 'utf8')).toBe(before);
    for (const [record, bytes] of originals) expect(await readFile(record, 'utf8')).toBe(bytes);
  } finally { preserve.mockRestore(); }
});

it('isolates an unenumerable legacy task directory and logs its real error once', async () => {
  await running.close();
  const { originals } = await seedPreSnapshotTasks(root);
  const dir = path.join(root, 'tasks/legacy-corrupt');
  const { RecordIO } = await import('../../../src/hub/store/record-io.js');
  const actual = RecordIO.prototype.taskDirNames;
  const injected = process.platform === 'win32' ? vi.spyOn(RecordIO.prototype, 'taskDirNames').mockImplementation(function (this: InstanceType<typeof RecordIO>, id, metrics) {
    if (id === 'legacy-corrupt') return Promise.reject(Object.assign(new Error('EACCES: scandir denied'), { code: 'EACCES' }));
    return actual.call(this, id, metrics);
  }) : undefined;
  if (!injected) await chmod(dir, 0o111);
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    running = await startServer({ root, port: 0 });
    for (let i = 0; i < 4; i++) {
      const response = await fetch(`${running.url}/state?include=closed`);
      expect(response.status).toBe(200);
      const state = await response.json() as StateResponse;
      expect(state.tasks).toHaveLength(5);
      expect(state.degraded).toEqual(['legacy-corrupt']);
    }
    expect(stderr.mock.calls.flat().join('').split('\n').filter(line => line.includes('task legacy-corrupt degraded'))).toHaveLength(1);
    const audit = (await hubRead(running.url, 'project')).versions;
    expect(audit).toHaveLength(1);
    expect(audit[0]!.payload.body).toContain('EACCES');
  } finally {
    stderr.mockRestore(); injected?.mockRestore();
    if (!injected) await chmod(dir, 0o755);
  }
  for (const [file, bytes] of originals) expect(await readFile(file, 'utf8')).toBe(bytes);
});

it('reports actual record damage through context.read turn and restores it through supported recovery and freeze', async () => {
  await running.close();
  const { originals } = await seedPreSnapshotTasks(root);
  running = await startServer({ root, port: 0 });
  const failure = await hubReadView(running.url, 'legacy-corrupt', { kind: 'turn', position: 'designing' }).catch(error => error);
  expect(failure.code).toBe('READ_VIEW_UNAVAILABLE');
  expect(failure.message).toContain('corrupt JSON');
  expect(failure.message).toContain('project migration audit');
  expect(failure.message).toContain('tut recover-record legacy-corrupt');
  const source = path.join(tmp, 'trusted-note.json');
  await writeFile(source, JSON.stringify({ task_id: 'legacy-corrupt', version: 1, role: 'human', content_type: 'note', timestamp: '2026-01-01', payload: { summary: 'restored note', body: 'Original trusted evidence.' } }));
  const recovery = await fetch(`${running.url}/recover-record`, { method: 'POST', body: JSON.stringify({ task_id: 'legacy-corrupt', record_file: 'v001.note.json', from_path: source }) });
  expect(recovery.status).toBe(200);
  expect((await fetch(`${running.url}/workflow/freeze-existing`, { method: 'POST', body: '{}' })).status).toBe(200);
  const turn = await hubReadView(running.url, 'legacy-corrupt', { kind: 'turn', position: 'designing' });
  expect(turn.versions[0]!.payload.summary).toBe('restored note');
  expect(turn.read_view).toMatchObject({ current_position: 'designing' });
  for (const [file, bytes] of originals) expect(await readFile(file, 'utf8')).toBe(bytes);
});

it('finishes legacy replay and a single audit before assembling the listener, preserving records and metadata', async () => {
  await running.close();
  const { ids, originals } = await seedPreSnapshotTasks(root);
  const metadata = new Map(await Promise.all(ids.map(async id => [id, JSON.parse(await readFile(path.join(root, 'tasks', id, 'meta.json'), 'utf8'))] as const)));
  // A hostile current declaration must never replace the packaged legacy policy.
  await writeFile(path.join(tmp, 'workflow.json'), '{ invalid current declaration');
  const { RecordIO } = await import('../../../src/hub/store/record-io.js');
  const { startServer: startHubServer } = await import('../../../src/hub/server.js');
  const { createRequestHandler } = await import('../../../src/app/http.js');
  let entered!: () => void, release!: () => void;
  const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const original = RecordIO.prototype.writeMeta;
  const writing = vi.spyOn(RecordIO.prototype, 'writeMeta').mockImplementation(async function (this: InstanceType<typeof RecordIO>, id, meta) {
    if (id === 'legacy-full' && meta.workflow_snapshot_ref) { entered(); await gate; }
    return original.call(this, id, meta);
  });
  const handler = vi.fn(createRequestHandler);
  const starting = startHubServer({ root, port: 0 }, handler);
  try {
    await enteredPromise;
    expect(handler).not.toHaveBeenCalled();
  } finally {
    release();
    try { running = await starting; } finally { writing.mockRestore(); }
  }
  const state = await (await fetch(`${running.url}/state?include=closed`)).json() as StateResponse;
  expect(state.degraded).toEqual(['legacy-corrupt']);
  expect(Object.fromEntries(state.tasks.map((task: { task_id: string; status: string }) => [task.task_id, task.status]))).toEqual({
    'legacy-full': 'approved', 'legacy-direct': 'reviewing', 'legacy-design': 'reviewing',
    'legacy-solo': 'pending_approval', 'legacy-default': 'implementing',
  });
  for (const [file, bytes] of originals) expect(await readFile(file, 'utf8')).toBe(bytes);
  for (const id of ids) {
    const meta = JSON.parse(await readFile(path.join(root, 'tasks', id, 'meta.json'), 'utf8'));
    expect(meta).toEqual(id === 'legacy-corrupt' ? metadata.get(id) : { ...metadata.get(id), workflow_snapshot_ref: { storage_version: 1, digest: expect.stringMatching(/^[a-f0-9]{64}$/) } });
  }
  const audit = (await hubRead(running.url, 'project')).versions;
  expect(audit).toHaveLength(1);
  expect(audit[0]).toMatchObject({ content_type: 'note', payload: { summary: '已自动迁移 5 个任务', migration: { failed: [{ task_id: 'legacy-corrupt' }] } } });
  expect(audit[0]!.payload.body).toContain('legacy-corrupt');
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    for (let i = 0; i < 3; i++) await fetch(`${running.url}/state?include=closed`);
    expect(stderr).not.toHaveBeenCalled();
  } finally { stderr.mockRestore(); }
  // Manual fallback remains available and does not add startup audit records.
  const result = await cli(['workflow', 'freeze-existing']).catch(error => error);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('HTTP 409');
  const manual = await fetch(`${running.url}/workflow/freeze-existing`, { method: 'POST', body: '{}' });
  expect(manual.status).toBe(409);
  expect(await manual.json()).toMatchObject({ frozen: [], failed: [{ task_id: 'legacy-corrupt' }] });
  expect((await hubRead(running.url, 'project')).versions).toEqual(audit);
});

it('names an unreadable frozen reference in the startup audit and keeps unrelated tasks and original records intact', async () => {
  const created = await hubCreate(running.url, { title: 'broken reference', description: 'scope', creator: 'human', role: 'human', flow: 'direct' });
  await hubPublish(running.url, { task_id: created.task_id, role: 'executor', content_type: 'note', payload: { summary: 'original', body: 'Retained record.' } });
  await running.close();
  const file = path.join(root, 'tasks', created.task_id, 'meta.json');
  const meta = JSON.parse(await readFile(file, 'utf8'));
  meta.workflow_snapshot_ref.digest = '0'.repeat(64);
  const bytes = JSON.stringify(meta);
  await writeFile(file, bytes);
  const recordFile = path.join(root, 'tasks', created.task_id, 'v001.note.json');
  const record = await readFile(recordFile, 'utf8');
  const { originals } = await seedPreSnapshotTasks(root);
  running = await startServer({ root, port: 0 });
  const state = await (await fetch(`${running.url}/state?include=closed`)).json() as StateResponse;
  expect(state.degraded).toEqual([created.task_id, 'legacy-corrupt'].sort());
  expect(state.tasks).toHaveLength(5);
  const audit = (await hubRead(running.url, 'project')).versions;
  expect(audit).toHaveLength(1);
  expect(audit[0]!.payload.body).toContain(created.task_id);
  expect(audit[0]!.payload.body).toContain('invalid or unreadable');
  expect(await readFile(file, 'utf8')).toBe(bytes);
  expect(await readFile(recordFile, 'utf8')).toBe(record);
  for (const [originalFile, originalBytes] of originals) expect(await readFile(originalFile, 'utf8')).toBe(originalBytes);
  expect((await new Store(root).freezeExisting()).failed.map(item => item.task_id)).toEqual([created.task_id, 'legacy-corrupt'].sort());
});

it('leaves healthy frozen stores unchanged and does not create or repeat a startup audit', async () => {
  const task = await hubCreate(running.url, { title: 'already frozen', description: 'scope', creator: 'human', role: 'human', flow: 'solo' });
  const file = path.join(root, 'tasks', task.task_id, 'meta.json');
  const before = await readFile(file, 'utf8');
  await running.close();
  running = await startServer({ root, port: 0 });
  expect(await readFile(file, 'utf8')).toBe(before);
  await expect(new Store(root, { readOnly: true }).readTask('project')).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
  expect((await new Store(root).migrateLegacyTasks()).frozen).toEqual([]);
  await expect(new Store(root, { readOnly: true }).readTask('project')).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
  // Simulate one pre-snapshot task, then verify a second boot is audit-idempotent.
  await running.close();
  const legacy = JSON.parse(before); delete legacy.workflow_snapshot_ref;
  await writeFile(file, JSON.stringify(legacy));
  running = await startServer({ root, port: 0 });
  const audit = (await hubRead(running.url, 'project')).versions;
  expect(audit).toHaveLength(1);
  expect(audit[0]!.payload.summary).toBe('已自动迁移 1 个任务');
  const migrated = await readFile(file, 'utf8');
  await running.close();
  running = await startServer({ root, port: 0 });
  expect(await readFile(file, 'utf8')).toBe(migrated);
  expect((await hubRead(running.url, 'project')).versions).toEqual(audit);
});
it('shares Store-owned snapshots through MCP, HTTP and built CLI without reopening role files', async () => {
  const a = await hubCreate(running.url, { title: 'mcp frozen', description: 'actual scope', creator: 'human', role: 'human', flow: 'custom', workflow: { path: 'workflow.json' }, cast: { audit_b: 'audit-command' } });
  const task = await hubRead(running.url, a.task_id);
  expect(task.workflow_digest).toBe(a.workflow_digest);
  expect(task.workflow_snapshot!.roles.find(r => r.id === 'audit_b')!.default_route).toEqual({ agent: 'codex', args: ['-m', 'audit'] });
  await writeFile(path.join(tmp, 'jobs/audit_b.md'), 'replaced');
  const { hubReadView } = await import('../../../src/core/hub-client.js');
  const oldTurn = await hubReadView(running.url, a.task_id, { kind: 'turn', position: 'second' });
  if (!('workflow_snapshot' in oldTurn)) throw Error('task snapshot missing');
  expect(oldTurn.workflow_snapshot).toEqual(task.workflow_snapshot);
  expect(oldTurn.workflow_snapshot!.roles.find(r => r.id === 'audit_b')!.skill_body).toBe('audit_b exact\r\nno final newline');
  expect(oldTurn.read_view.kind).toBe('turn');
  expect((await cli(['skill', 'audit_b', '--task', a.task_id])).stdout).toBe('audit_b exact\r\nno final newline');
  const pub = await hubPublish(running.url, { task_id: a.task_id, role: 'architect', content_type: 'design', payload: { summary: 'plan', body: 'actual plan' } });
  const incremental = await hubRead(running.url, a.task_id, 999);
  expect(incremental.versions).toEqual([]);
  expect(incremental.workflow_snapshot).toEqual(task.workflow_snapshot);
  const state = await (await fetch(`${running.url}/state`)).json() as { tasks: { task_id: string; workflow_digest: string; state_properties: unknown }[] };
  const entry = state.tasks.find((t: { task_id: string }) => t.task_id === a.task_id);
  expect(entry!.workflow_digest).toBe(pub.workflow_digest); expect(entry!.state_properties).toEqual(pub.state_properties);
  const b = await cli(['create', '--title', 'cli frozen', '--description', 'actual scope', '--creator', 'human', '--role', 'human', '--workflow-file', 'workflow.json', '--flow', 'custom', '--cast', 'audit_b=audit-command']);
  expect(b.stdout).toContain('cli-frozen');
  expect((await hubRead(running.url, 'cli-frozen')).cast).toEqual({ audit_b: 'audit-command' });
  const before = await readFile(path.join(root, 'tasks', a.task_id, 'meta.json'), 'utf8');
  const bad = await fetch(`${running.url}/workflow/freeze-existing`, { method: 'POST', body: JSON.stringify({ workflow: { path: 'workflow.json' } }) });
  expect(bad.status).toBe(400);
  expect((await cli(['workflow', 'freeze-existing'])).stdout).toContain('skipped');
  expect(await readFile(path.join(root, 'tasks', a.task_id, 'meta.json'), 'utf8')).toBe(before);
});

it('renders Host cards from the requested frozen task and keeps worker skills verbatim', async () => {
  const { renderWorkflowHostSkill, renderBuiltinHostSkill } = await import('../../../src/core/cli/builtin-host-skill.js');
  const a = await hubCreate(running.url, { title: 'host frozen cards', description: 'scope', creator: 'human', role: 'human', flow: 'direct' });
  const task = await hubRead(running.url, a.task_id);
  const handwriting = await readFile(hostSkillFile('host.md'), 'utf8');
  const host = await cli(['skill', 'host', '--task', a.task_id]);
  expect(host.stderr).toBe('');
  expect(host.stdout).toBe(renderWorkflowHostSkill(handwriting, task.workflow_snapshot!));
  expect(host.stdout).not.toBe(renderBuiltinHostSkill(handwriting));
  expect(host.stdout).not.toContain('已验收（approved）');
  for (const role of task.workflow_snapshot!.roles) {
    expect((await cli(['skill', role.id, '--task', a.task_id])).stdout).toBe(role.skill_body);
  }
});

it.each(['flow', 'position'] as const)('renders a declared %s identifier through the real Host CLI', async variant => {
  const declaration = scenario();
  declaration.flows = [declaration.flows[0]!];
  for (const role of declaration.roles) role.skill = `jobs/${role.id}.md`;
  const flow = declaration.flows[0]!;
  if (variant === 'flow') flow.id = 'pipeline_gamma';
  else {
    const rename = (value: unknown): unknown => typeof value === 'string' ? value === 'implementing' ? 'fabricate_gamma' : value
      : Array.isArray(value) ? value.map(rename)
      : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key === 'implementing' ? 'fabricate_gamma' : key, rename(item)])) : value;
    declaration.flows[0] = rename(flow) as typeof flow;
  }
  await writeFile(path.join(tmp, 'host-identifiers.json'), JSON.stringify(declaration));
  const created = await hubCreate(running.url, {title:`host identifier ${variant}`,description:'scope',creator:'test',role:'human',flow:declaration.flows[0]!.id,workflow:{path:'host-identifiers.json'}});
  const result = await cli(['skill', 'host', '--task', created.task_id]);
  expect(result.stderr).toBe('');
  expect(result.stdout.split('## 机器生成的 Host 协议')[1]?.match(/^### /gm)).toHaveLength(3);
  expect(result.stdout).toContain(variant === 'flow' ? 'pipeline_gamma（pipeline_gamma）从设计中（designing）开始' : '| fabricate_gamma（fabricate_gamma） | 执行者 | 人 |');
});

it('renders a valid frozen flow with no withdrawal action', async () => {
  const declaration = scenario();
  declaration.flows = [declaration.flows.find(flow => flow.id === 'solo')!];
  declaration.flows[0]!.id = 'local_gamma';
  declaration.roles = declaration.roles.filter(role => role.id !== 'reviewer');
  for (const role of declaration.roles) role.skill = `jobs/${role.id}.md`;
  await writeFile(path.join(tmp, 'host-local.json'), JSON.stringify(declaration));
  const created = await hubCreate(running.url, {title:'host without withdrawal',description:'scope',creator:'test',role:'human',flow:'local_gamma',workflow:{path:'host-local.json'}});
  const result = await cli(['skill', 'host', '--task', created.task_id]);
  expect(result.stderr).toBe('');
  expect(result.stdout).toContain('local_gamma（local_gamma）');
  expect(result.stdout).toContain('| 实现中（implementing） | 执行者 | 人 |');
  expect(result.stdout).not.toContain('收回交付：');
  expect(result.stdout.split('## 机器生成的 Host 协议')[1]?.match(/^### /gm)).toHaveLength(3);
});

it('keeps same-named positions scoped to each frozen flow through the real Host CLI', async () => {
  const declaration = scenario();
  declaration.flows = declaration.flows.filter(flow => flow.id === 'full' || flow.id === 'direct' || flow.id === 'solo');
  for (const role of declaration.roles) role.skill = `jobs/${role.id}.md`;
  const direct = declaration.flows.find(flow => flow.id === 'direct')!;
  const changeDirectRole = (role: string) => {
    for (const [id, node] of Object.entries(direct.nodes)) {
      if (node.kind === 'work' && ['implementing', 'revising'].includes(id)) node.role = role;
      if (node.kind === 'review' && node.withdraw) node.withdraw.role = role;
    }
  };
  const file = path.join(tmp, 'host-flow-roles.json');
  changeDirectRole('architect');
  await writeFile(file, JSON.stringify(declaration));
  const outputs = new Map<string, string>();
  let fullTask = '';
  for (const flow of ['full', 'direct', 'solo']) {
    const created = await hubCreate(running.url, {title:`host scoped ${flow}`,description:'scope',creator:'test',role:'human',flow,workflow:{path:'host-flow-roles.json'}});
    if (flow === 'full') fullTask = created.task_id;
    const result = await cli(['skill', 'host', '--task', created.task_id]);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain(`| 实现中（implementing） | ${flow === 'direct' ? '设计者' : '执行者'} | 人 |`);
    if (flow !== 'solo') expect(result.stdout).toContain(`| 修订中（revising） | ${flow === 'direct' ? '设计者' : '执行者'} | 人 |`);
    else expect(result.stdout).not.toContain('收回交付：');
    outputs.set(flow, result.stdout);
  }
  changeDirectRole('executor');
  await writeFile(file, JSON.stringify(declaration));
  expect((await cli(['skill', 'host', '--task', fullTask])).stdout).toBe(outputs.get('full'));
  const independent = await hubCreate(running.url, {title:'host unchanged full roles',description:'scope',creator:'test',role:'human',flow:'full',workflow:{path:'host-flow-roles.json'}});
  const result = await cli(['skill', 'host', '--task', independent.task_id]);
  for (const position of ['实现中（implementing）', '修订中（revising）']) {
    const row = (output: string) => output.split('\n').find(line => line.startsWith(`| ${position} |`));
    expect(row(result.stdout)).toBe(row(outputs.get('full')!));
  }
}, 15_000);

it('consumes a fully renamed multi-review workflow through reject, revision and approval closure', async () => {
  const names: Record<string,string> = {architect:'planner',executor:'builder',reviewer:'auditor',audit_b:'inspector',designing:'outline',implementing:'craft',first:'audit_one',second:'audit_two',revising:'repair',pending_approval:'consent',closed:'approved'};
  const rename = (value: unknown): unknown => typeof value === 'string' ? names[value] ?? value : Array.isArray(value) ? value.map(rename) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key,item]) => [names[key] ?? key, rename(item)])) : value;
  const declaration = rename(custom()) as ReturnType<typeof custom>;
  declaration.flows[0]!.nodes.approved!.kind = 'closed';
  for (const role of declaration.roles) { role.skill = `jobs/${role.id}.md`; await writeFile(path.join(tmp, role.skill), `Frozen ${role.id}`); }
  await writeFile(path.join(tmp, 'renamed.json'), JSON.stringify(declaration));
  const created = await hubCreate(running.url, {title:'renamed',description:'scope',creator:'test',role:'human',flow:'custom',workflow:{path:'renamed.json'}});
  const host = await cli(['skill', 'host', '--task', created.task_id]);
  expect(host.stderr).toBe('');
  expect(host.stdout).toContain('custom（custom）');
  expect(host.stdout).toContain('| craft（craft） | 实现作者 | 人 |');
  expect(host.stdout).toContain('| audit_one（audit_one） | 评审者 | 人 |');
  expect(host.stdout).toContain('| audit_two（audit_two） | 独立评审 | 人 |');
  const { defaultFetchState } = await import('../../../src/core/notifier/engine.js');
  const { assertLaunchStateGate } = await import('../../../src/protocol/launch-policy.js');
  const { effectiveCloseDecisionVersion } = await import('../../../src/core/run/close-audit.js');
  const { prepareWorkflowLaunch, verifyWorkflowLaunch } = await import('../../../src/core/launcher/frozen-workflow.js');
  const step = async (role:string, type:string, more = {}) => hubPublish(running.url,{task_id:created.task_id,role,content_type:type,payload:{summary:type,body:'actual scope and evidence',...more}});
  let state = await defaultFetchState(`${running.url}/state?include=closed`);
  let task = state.tasks.find(t=>t.task_id===created.task_id)!;
  expect(task.status).toBe('outline');
  const launch = await prepareWorkflowLaunch(task,'planner',tmp);
  expect(await readFile(launch.skill_path,'utf8')).toBe('Frozen planner');
  await writeFile(path.join(tmp,'jobs/planner.md'),'changed outside snapshot');
  await verifyWorkflowLaunch(running.url,created.task_id,'planner',launch,0);
  assertLaunchStateGate({kind:'round',task_id:created.task_id,role:'planner',fresh:false,via:'auto'},task);
  await step('planner','design'); await step('builder','code_changes');
  await step('auditor','review',{verdict:'pass',ref_version:2});
  await step('inspector','review',{verdict:'pass',ref_version:2});
  task = (await defaultFetchState(`${running.url}/state?include=closed`)).tasks.find(t=>t.task_id===created.task_id)!;
  expect(task.state_properties).toMatchObject({human_gate:true,terminal:false,absorbing:false});
  expect(() => assertLaunchStateGate({kind:'round',task_id:created.task_id,role:'inspector',fresh:true,via:'auto'},task)).toThrow();
  expect(task.pending_since).toBeTruthy();
  await cli(['decide',created.task_id,'--decision','reject','--by','test']);
  await step('builder','revision',{ref_version:5});
  await step('auditor','review',{verdict:'pass',ref_version:6});
  await step('inspector','review',{verdict:'pass',ref_version:6});
  await step('human','decision',{decision:'approve'});
  const closed = await hubRead(running.url,created.task_id);
  expect(closed.status).toBe('approved');
  expect(closed.state_properties).toMatchObject({terminal:true,absorbing:true});
  expect(effectiveCloseDecisionVersion(closed.versions,closed.workflow_snapshot)).toBe(9);
  expect((await fetch(`${running.url}/state`).then(r=>r.json()) as {tasks:{task_id:string}[]}).tasks.some(t=>t.task_id===created.task_id)).toBe(false);
  const watched = await exec(process.execPath,[path.resolve('dist/cli.js'),'watch',created.task_id,'--url',running.url],{cwd:tmp,env:{...process.env,TUT_HUB_ROOT:tmp}}).then(()=>0,error=>error.code);
  expect(watched).toBe(2);
  await step('builder','revision',{ref_version:5}); // late delivery leaves closure intact and warns
  await step('human','decision',{decision:'close'});
  const late = await hubRead(running.url,created.task_id);
  expect(effectiveCloseDecisionVersion(late.versions,late.workflow_snapshot)).toBe(9);
  await expect(verifyWorkflowLaunch(running.url,created.task_id,'planner',launch)).rejects.toThrow();
});

it.each([undefined, 2, 'digest'])('refuses protocol %s before CLI requests, Notifier actions, marker or spawn', async version => {
  const { main } = await import('../../../src/cli.js');
  const { Notifier } = await import('../../../src/core/notifier/notifier.js');
  const { prepareWorkflowLaunch } = await import('../../../src/core/launcher/frozen-workflow.js');
  const { HeadlessRuntime } = await import('../../../src/standalone/launcher-detached/runtime.js');
  const { defaultFetchState } = await import('../../../src/core/notifier/engine.js');
  const created = await hubCreate(running.url,{title:'fence',description:'scope',creator:'test',role:'human',flow:'direct'});
  const healthy = await defaultFetchState(`${running.url}/state?include=closed`);
  const task = healthy.tasks.find(t=>t.task_id===created.task_id)!;
  const workflow = await prepareWorkflowLaunch(task,'executor',tmp);
  const originalFetch = globalThis.fetch;
  let business = 0;
  const bad = {...healthy,workflow_protocol_version:version==='digest'?1:version,tasks:healthy.tasks.map(task=>version==='digest'?{...task,workflow_digest:'0'.repeat(64)}:task)};
  vi.stubGlobal('fetch', async (target: string | URL, init?: RequestInit) => {
    if (new URL(target).pathname === '/identity') return new Response(JSON.stringify({hub_root:tmp,workflow_protocol_version:bad.workflow_protocol_version}),{status:200,headers:{'content-type':'application/json'}});
    if (String(target).includes('/state')) return new Response(JSON.stringify({...bad,hub_root:tmp}),{status:200,headers:{'content-type':'application/json'}});
    if (init?.method === 'POST' && /\"name\":\"context\.(publish|create|decide)/.test(String(init.body))) business++;
    return originalFetch(target,init);
  });
  const marker = vi.fn(), spawn = vi.fn(), logs: string[] = [];
  const notifier = new Notifier({url:running.url,interval:5,eventPort:0,stallTimeoutMin:30},{fetchState:async()=>bad,markLaunched:marker,launch:spawn,log:line=>logs.push(line),channelsFor:()=>[]});
  const out = vi.spyOn(process.stdout,'write').mockReturnValue(true), err=vi.spyOn(process.stderr,'write').mockReturnValue(true);
  vi.stubEnv('TUT_HUB_ROOT',tmp);
  try {
    expect(await main(['publish',created.task_id,'--role','executor','--content-type','code_changes','--summary','must not land','--body','scope','--url',running.url])).toBe(1);
    await notifier.requestCompare();
    expect(logs.join('\n')).toContain('WORKFLOW_PROTOCOL_MISMATCH');
    expect(marker).not.toHaveBeenCalled();expect(spawn).not.toHaveBeenCalled();
    const runtime = new HeadlessRuntime(tmp,{hubUrl:running.url,read:async()=>[],log:()=>{},send:async()=>{},start:spawn});
    const plan = {task_id:created.task_id,title:'fence',role:'executor',workflow,hubUrl:running.url,hubRoot:tmp,route:{agent:'test',args:[]},base_version:0,attempt_id:crypto.randomUUID()} as never;
    await expect(runtime.mark(plan)).rejects.toThrow('WORKFLOW_PROTOCOL_MISMATCH');
    expect((await runtime.launchAndSettle(plan)).kind).toBe('skipped');
    const {runStartNextTui}=await import('../../../src/herdr/launcher/start-next.js');
    expect(await runStartNextTui({url:running.url,force:false},task,{kind:'round',task_id:created.task_id,role:'executor',fresh:false,via:'start-next'})).toBe(1);
    const {buildLaunchInvocation}=await import('../../../src/protocol/launch-codec.js');
    const {runLaunchEntry}=await import('../../../src/herdr/launcher/entry.js');
    const request={kind:'round' as const,task_id:created.task_id,role:'executor',fresh:false,via:'start-next' as const};
    const invocation=buildLaunchInvocation({request,workflow,base_version:0,hub_url:running.url,route:{agent:'node',args:[]},route_source:'task-cast',context:{hubRoot:tmp,routingRoot:tmp,checkoutRoot:tmp,checkout:{kind:'current'},context:{kind:'shared'},source:'legacy'},naming:{tab_label:'fixture',pane_label:'fixture'},prompt:'fixture',resolved_target:{kind:'native',executable:process.execPath,prefix_args:[],source_path:process.execPath},effective_agent:{executable:process.execPath,args:[],env:{}}});
    await expect(runLaunchEntry({kind:'round',request,invocation})).rejects.toThrow('WORKFLOW_PROTOCOL_MISMATCH');
    expect(spawn).not.toHaveBeenCalled();expect(business).toBe(0);
  } finally { await notifier.close(); vi.unstubAllGlobals();vi.unstubAllEnvs();out.mockRestore();err.mockRestore(); }
  expect((await hubRead(running.url,created.task_id)).versions).toEqual([]);
});

it('keeps a landed marker but does not execute a plan after its snapshot digest changes', async () => {
  const { defaultFetchState } = await import('../../../src/core/notifier/engine.js');
  const { prepareWorkflowLaunch } = await import('../../../src/core/launcher/frozen-workflow.js');
  const { HeadlessRuntime } = await import('../../../src/standalone/launcher-detached/runtime.js');
  const created = await hubCreate(running.url,{title:'digest fence',description:'scope',creator:'test',role:'human',flow:'direct'});
  const state=await defaultFetchState(`${running.url}/state?include=closed`),task=state.tasks.find(t=>t.task_id===created.task_id)!;
  const workflow=await prepareWorkflowLaunch(task,'executor',tmp);
  const spawn=vi.fn(),runtime=new HeadlessRuntime(tmp,{hubUrl:running.url,read:async()=>[],log:()=>{},send:async()=>{},start:spawn});
  const plan={task_id:created.task_id,title:task.title,role:'executor',workflow,hubUrl:running.url,hubRoot:tmp,route:{agent:'test',args:[]},route_source:'task-cast',base_version:0,trigger_version:0,target_digest:'sha256:fixture',attempt_id:crypto.randomUUID()} as never;
  await runtime.mark(plan);
  const realFetch=globalThis.fetch;
  vi.stubGlobal('fetch',async(target:string|URL,init?:RequestInit)=>{
    const response=await realFetch(target,init);
    if(!String(target).includes('/state'))return response;
    const body=await response.json() as {tasks:{workflow_digest:string}[]};
    body.tasks.forEach(t=>t.workflow_digest='0'.repeat(64));
    return new Response(JSON.stringify(body),{status:200,headers:{'content-type':'application/json'}});
  });
  try { expect((await runtime.launchAndSettle(plan)).kind).toBe('skipped');expect(spawn).not.toHaveBeenCalled(); }
  finally {vi.unstubAllGlobals();}
  const read=await hubRead(running.url,created.task_id);expect(read.versions).toHaveLength(1);expect(read.versions[0]!.payload.launch).toBeDefined();
});

it.each(['close', 'gate', 'role', 'position', 'attention'])('blocks TUI and detached execution when %s lands between state and read', async change => {
  const { defaultFetchState } = await import('../../../src/core/notifier/engine.js');
  const { prepareWorkflowLaunch } = await import('../../../src/core/launcher/frozen-workflow.js');
  const { HeadlessRuntime } = await import('../../../src/standalone/launcher-detached/runtime.js');
  const { RunStore } = await import('../../../src/core/run/store.js');
  const { buildLaunchInvocation } = await import('../../../src/protocol/launch-codec.js');
  const { runLaunchEntry } = await import('../../../src/herdr/launcher/entry.js');
  for (const mode of ['detached', 'tui']) {
    const created = await hubCreate(running.url,{title:`race ${change} ${mode}`,description:'scope',creator:'test',role:'human',flow:'direct'});
    const task=(await defaultFetchState(`${running.url}/state?include=closed`)).tasks.find(t=>t.task_id===created.task_id)!;
    const workflow=await prepareWorkflowLaunch(task,'executor',tmp);
    const spawn=vi.fn(),runtime=new HeadlessRuntime(tmp,{hubUrl:running.url,read:async()=>[],log:()=>{},send:async()=>{},start:spawn});
    const plan={task_id:created.task_id,title:task.title,role:'executor',workflow,hubUrl:running.url,hubRoot:tmp,route:{agent:'test',args:[]},route_source:'task-cast',base_version:0,trigger_version:0,target_digest:'sha256:fixture',attempt_id:crypto.randomUUID()} as never;
    await runtime.mark(plan);
    let injected=false;
    const realFetch=globalThis.fetch;
    const step=(role:string,content_type:string,payload:Record<string,unknown>)=>hubPublish(running.url,{task_id:created.task_id,role,content_type,payload:{summary:'interleaved record',body:'actual record',...payload}});
    vi.stubGlobal('fetch',async(target:string|URL,init?:RequestInit)=>{
      const response=await realFetch(target,init);
      if(String(target).includes('/state')&&!injected) {
        // The response contains the old fold; context.read will see the new one.
        injected=true;
        if(change==='close')await step('human','decision',{decision:'close',by:'test'});
        else if(change==='attention')await step('human','decision',{decision:'approve',by:'test'});
        else {
          await step('executor','code_changes',{});
          if(change!=='role')await step('reviewer','review',{verdict:change==='gate'?'pass':'fail_code',ref_version:2});
        }
      }
      return response;
    });
    try {
      if(mode==='detached')expect((await runtime.launchAndSettle(plan)).kind).toBe('skipped');
      else {
        const request={kind:'round' as const,task_id:created.task_id,role:'executor',fresh:false,via:'start-next' as const};
        const invocation=buildLaunchInvocation({request,workflow,base_version:1,hub_url:running.url,route:{agent:'node',args:[]},route_source:'task-cast',context:{hubRoot:tmp,routingRoot:tmp,checkoutRoot:tmp,checkout:{kind:'current'},context:{kind:'shared'},source:'legacy'},naming:{tab_label:'fixture',pane_label:'fixture'},prompt:'fixture',resolved_target:{kind:'native',executable:process.execPath,prefix_args:[],source_path:process.execPath},effective_agent:{executable:process.execPath,args:[],env:{}}});
        await expect(runLaunchEntry({kind:'round',request,invocation})).rejects.toThrow('VERSION_CONFLICT');
      }
      expect(injected).toBe(true);expect(spawn).not.toHaveBeenCalled();expect(new RunStore(tmp).list()).toEqual([]);
    } finally {vi.unstubAllGlobals();}
    const log=await hubRead(running.url,created.task_id);
    expect(log.versions.filter(r=>r.payload.launch)).toHaveLength(1);
  }
});

it('closes built managed rounds using the prompted position, including two seats of one reviewer role', async () => {
  const { pathToFileURL } = await import('node:url');
  const built = <T>(file: string) => import(pathToFileURL(path.resolve('dist', file)).href) as Promise<T>;
  const client = await built<typeof import('../../../src/core/hub-client.js')>('core/hub-client.js');
  await running.close();
  running = await (await built<typeof import('../../../src/app/server.js')>('app/server.js')).startServer({ root, port: 0 });
  const { buildHeadlessPlan } = await built<typeof import('../../../src/standalone/launcher-detached/plan.js')>('standalone/launcher-detached/plan.js');
  const { HeadlessRuntime } = await built<typeof import('../../../src/standalone/launcher-detached/runtime.js')>('standalone/launcher-detached/runtime.js');
  const { complete } = await built<typeof import('../../../src/core/run/store.js')>('core/run/store.js');
  const packaged = await client.hubCreate(running.url, { title: 'packaged frozen jobs', description: 'scope', creator: 'test', role: 'human', flow: 'direct' });
  const packagedTask = await client.hubRead(running.url, packaged.task_id);
  for (const role of ['architect', 'executor', 'reviewer']) {
    expect(packagedTask.workflow_snapshot!.roles.find(r => r.id === role)!.skill_body).toBe(await readFile(roleSkillPath(role), 'utf8'));
  }
  const declaration = custom('same-role');
  // Exercise the packaged source -> generated assets -> snapshot chain.
  for (const role of declaration.roles) role.skill = roleSkillPath(role.id);
  await writeFile(path.join(tmp, 'turn-workflow.json'), JSON.stringify(declaration));
  const worker = path.join(tmp, 'worker.mjs');
  await writeFile(worker, `
    import {readFile,writeFile} from 'node:fs/promises';
    import {hubReadView,hubPublish} from ${JSON.stringify(pathToFileURL(path.resolve('dist/core/hub-client.js')).href)};
    const prompt=process.argv.at(-1);
    const [,role,position]=prompt.match(/role: ([^，]+)，position: ([^）]+)/);
    const task=prompt.match(/读取任务 ([^，]+)，/)[1];
    const view=JSON.parse(prompt.match(/传 view:(\\{[^}]+\\})/)[1].replace(/(kind|position):/g,'"$1":'));
    if(view.position!==position)throw Error('position mismatch');
    const skill=await readFile(prompt.match(/role skill（([^）]+)）/)[1],'utf8');
    if(!skill.includes('view:{kind:"turn"'))throw Error('missing frozen reading instructions');
    const project=await hubReadView(process.env.TUT_HUB_URL,'project',{kind:'turn'});
    const turn=await hubReadView(process.env.TUT_HUB_URL,task,view);
    const type=position==='designing'?'design':position==='implementing'?'code_changes':'review';
    const result=await hubPublish(process.env.TUT_HUB_URL,{task_id:task,role,content_type:type,
      payload:{summary:'worker delivery',body:'Worker read the prompted turn and frozen skill before publishing.',
        ...(type==='review'?{verdict:'pass',ref_version:turn.versions.find(r=>r.content_type==='code_changes').version}:{})}});
    await writeFile(process.env.TURN_REPORT,JSON.stringify({prompt,position,view,project,turn,result}));
  `);
  await writeFile(path.join(root, 'config.json'), JSON.stringify({ flow_mode: 'manual', agent_bindings: { 'turn-worker': {
    schema_version: 1, id: 'turn-worker', command: { executable: process.execPath, argv: [worker, { slot: 'prompt' }] }, input: { kind: 'argv' },
  } } }));
  const created = await client.hubCreate(running.url, { title: 'turn roundtrip', description: 'Original requirement\nFull closing condition', creator: 'test', role: 'human', flow: 'custom', workflow: { path: 'turn-workflow.json' }, cast: { architect: 'binding:turn-worker', executor: 'binding:turn-worker', reviewer: 'binding:turn-worker' } });
  await client.hubPublish(running.url, { task_id: 'project', role: 'human', content_type: 'note', payload: { summary: 'project norm', body: 'Original project requirement' } });
  const runtime = new HeadlessRuntime(tmp, { send: async () => {}, log: () => {}, read: async id => (await client.hubRead(running.url, id)).versions });
  for (const position of ['designing', 'implementing', 'first', 'second']) {
    const task = await client.hubRead(running.url, created.task_id);
    expect(task.status).toBe(position);
    const role = task.state_properties!.waiting_for.replace('agent:', '');
    const report = path.join(tmp, `${position}.json`);
    const plan = await buildHeadlessPlan({ task: { ...task, version: task.versions.at(-1)?.version ?? 0 }, role, records: task.versions,
      hubRoot: tmp, hubUrl: running.url, eventUrl: 'http://127.0.0.1:1', env: { ...process.env, TUT_PROJECT_ROOT: tmp, TURN_REPORT: report } });
    expect(plan.prompt).toContain(`position: ${position}`);
    expect(await readFile(plan.workflow!.skill_path, 'utf8')).toBe(await readFile(roleSkillPath(role), 'utf8'));
    await runtime.mark(plan);
    const launched = await runtime.launchAndSettle(plan);
    expect(launched.kind).toBe('launched');
    if (launched.kind !== 'launched') throw Error(JSON.stringify(launched));
    try {
      await vi.waitFor(() => expect(complete(runtime.store.read(launched.run_id))).toBe(true), { timeout: 20000 });
      const meta = runtime.store.read(launched.run_id);
      expect(meta.exit_code, await readFile(runtime.store.logPath(launched.run_id), 'utf8')).toBe(0);
      const observed = JSON.parse(await readFile(report, 'utf8'));
      expect(observed.view).toEqual({ kind: 'turn', position });
      expect(observed.turn.read_view.requested_position).toBe(position);
      expect(observed.turn.description).toBe(task.description);
      expect(observed.project.versions).toEqual([]);
      expect(observed.result.version).toBeGreaterThan(plan.base_version);
      if (position === 'second') {
        expect(observed.turn.versions.some((r: { content_type: string }) => r.content_type === 'review')).toBe(false);
        expect(observed.turn.record_index.some((r: { content_type: string }) => r.content_type === 'review')).toBe(true);
      }
    } finally {
      if (!complete(runtime.store.read(launched.run_id))) await (await built<typeof import('../../../src/core/run/control.js')>('core/run/control.js')).stopRun(runtime.store, launched.run_id);
    }
  }
  expect((await client.hubRead(running.url, created.task_id)).status).toBe('pending_approval');
}, 90000);

it('relocates via built CLI/HTTP, exposes partial failures, rejects injection, and keeps default read output', async () => {
  const a = await hubCreate(running.url, { title: 'relocate healthy', description: 'scope', creator: 'human', role: 'human', flow: 'custom', workflow: { path: 'workflow.json' }, cast: { audit_b: 'actual-command' } });
  const before = await hubRead(running.url, a.task_id);
  const file = path.join(root, 'tasks', a.task_id, 'meta.json');
  const original = await readFile(file);
  const preview = await cli(['workflow', 'relocate-snapshots', '--to', 'inline', '--task', a.task_id, '--dry-run']);
  expect(JSON.parse(preview.stdout).converted).toHaveLength(1);
  expect(await readFile(file)).toEqual(original);
  expect(JSON.parse((await cli(['workflow', 'relocate-snapshots', '--to', 'inline', '--task', a.task_id])).stdout).failed).toEqual([]);
  expect(await hubRead(running.url, a.task_id)).toEqual(before);
  expect(JSON.parse((await cli(['workflow', 'relocate-snapshots', '--to', 'inline'])).stdout).skipped).toContain(a.task_id);
  const b = await hubCreate(running.url, { title: 'relocate broken', description: 'scope', creator: 'human', role: 'human', flow: 'solo' });
  await writeFile(path.join(root, 'tasks', b.task_id, 'meta.json'), '{broken');
  const post = (body: unknown) => fetch(`${running.url}/workflow/relocate-snapshots`, { method: 'POST', body: JSON.stringify(body) });
  const partial = await post({ to: 'refs' });
  expect(partial.status).toBe(409);
  expect(await partial.json()).toMatchObject({ converted: [{ task_id: a.task_id }], failed: [{ task_id: b.task_id }] });
  const error = await cli(['workflow', 'relocate-snapshots', '--to', 'refs']).catch(error => error);
  expect(error.code).toBe(1); expect(JSON.parse(error.stdout).failed[0].task_id).toBe(b.task_id);
  expect(error.stderr).toContain('HTTP 409');
  expect(await hubRead(running.url, a.task_id)).toEqual(before);
  for (const body of [{ to: 'bad' }, { to: 'inline', workflow: {} }, { to: 'refs', dry_run: 'true' }, { to: 'refs', path: tmp }]) {
    expect((await post(body)).status).toBe(400);
  }
  expect((await fetch(`${running.url}/workflow/relocate-snapshots`)).status).toBe(405);
  for (const args of [ ['--to', 'bad'], ['--to', 'refs', '--dry-run=false'], ['--to', 'refs', '--rule', 'x'], ['--to', 'refs', '--to', 'inline'] ]) {
    expect((await cli(['workflow', 'relocate-snapshots', ...args]).catch(error => error)).code).toBe(1);
  }
});
