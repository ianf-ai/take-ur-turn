import { bindLegacyFixture } from '../../helpers/legacy-workflow.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { startServer, type RunningServer } from '../../../src/app/server.js';
import { Store } from '../../../src/hub/store.js';
import { hubRead, hubReadVia, HubSession } from '../../../src/core/hub-client.js';
import { createMcpServer } from '../../../src/hub/mcp-server.js';
import { COMPILED_CATALOG } from '../../../src/hub/catalog-protocol.js';
import { compileCatalog } from '../../../src/hub/record-catalog.js';
import { initialRelations } from '../../../src/hub/record-relations.js';
import { publicationGuidance } from '../../../src/hub/publication-guidance.js';
import { usageFor } from '../../../src/core/cli/usage.js';
import type { RecordCatalog } from '../../../src/protocol/record-catalog.js';
import type { ReadTaskResult } from '../../../src/hub/store.js';

const exec = promisify(execFile);
const payload = { summary: 'Evidence', body: 'Checked actual behavior' };
const workPhases = ['initial', 'response', 'evaluation', 'withdrawal', 'reference'];
let temporary: string, root: string, store: Store, running: RunningServer;
beforeEach(async () => {
  temporary = mkdtempSync(path.join(os.tmpdir(), 'tut-guidance-'));
  root = path.join(temporary, '.context-hub');
  store = new Store(root);
  running = await startServer({ root, port: 0 });
});
afterEach(async () => { await running?.close(); rmSync(temporary, { recursive: true, force: true }); });

describe('full-log guidance at every read outlet', () => {
  it('returns identical guidance in Store, HTTP logs, MCP, both clients and built CLI JSON', async () => {
    const { task_id } = await store.createTask({ title: 'Guidance outlets', description: 'd', creator: 'test', role: 'human', flow: 'direct' });
    await store.append(task_id, { role: 'executor', content_type: 'code_changes', payload });
    await store.append(task_id, { role: 'reviewer', content_type: 'review', payload: { ...payload, verdict: 'fail_code', ref_version: 1 } });
    const expected = await store.readTask(task_id);
    const client = new Client({ name: 'guidance-test', version: '1' });
    const session = new HubSession(running.url);
    await client.connect(new StreamableHTTPClientTransport(new URL(`${running.url}/mcp`)) as unknown as Transport);
    try {
      const mcp = await client.callTool({ name: 'context.read', arguments: { task_id, since_version: 99 } });
      const content = mcp.content as { type: string; text: string }[];
      const direct = JSON.parse(content.find(c => c.type === 'text')!.text) as ReadTaskResult;
      const http = await (await fetch(`${running.url}/tasks/${task_id}/versions`)).json() as ReadTaskResult;
      const oneShot = await hubRead(running.url, task_id, 2);
      const resident = await hubReadVia(session, task_id, 99);
      const cli = await exec(process.execPath, [path.resolve('dist/cli.js'), 'read', task_id, '--json', '--since-version', '99', '--url', running.url], { cwd: temporary, env: { ...process.env, TUT_HUB_ROOT: temporary } });
      const json = JSON.parse(cli.stdout) as ReadTaskResult;
      for (const read of [direct, http, oneShot, resident, json]) {
        expect(read.status).toBe(expected.status);
        expect(read.publication_options).toEqual(expected.publication_options);
        expect(read.publication_guidance).toEqual(expected.publication_guidance);
        expect(read.publication_guidance!.basis_version).toBe(2);
      }
      expect(direct.versions).toEqual([]);
      expect(json.versions).toEqual([]);
      const human = await exec(process.execPath, [path.resolve('dist/cli.js'), 'read', task_id, '--url', running.url], { cwd: temporary, env: { ...process.env, TUT_HUB_ROOT: temporary } });
      expect(human.stdout).toContain('本轮指引');
      expect(human.stdout).toContain('executor:');
      expect(human.stdout).toContain('回应 v2');
      expect(human.stdout).toContain('ref_version 填 2');
      expect(human.stdout).toContain('reviewer:');
      const tools = await client.listTools();
      expect(tools.tools.find(t => t.name === 'context.read')!.description).toContain('publication_guidance');
    } finally { await client.close(); await session.close(); }
  });

  it.each(['full', 'direct', 'solo', 'design'] as const)('keeps %s initial, delivery, human gate and ended observations coherent', async flow => {
    const { task_id } = await store.createTask({ title: `guidance-${flow}`, description: 'd', creator: 'test', role: 'human', flow });
    const first = await hubRead(running.url, task_id, 99);
    expect(first.publication_guidance!.basis_version).toBe(0);
    if (flow === 'full' || flow === 'design') await store.append(task_id, { role: 'architect', content_type: 'design', payload });
    if (flow !== 'design') await store.append(task_id, { role: 'executor', content_type: 'code_changes', payload });
    if (flow !== 'solo') {
      const delivered = await store.readTask(task_id);
      const ref = delivered.versions.at(-1)!.version;
      await store.append(task_id, { role: 'reviewer', content_type: 'review', payload: { ...payload, verdict: 'pass', ref_version: ref } });
    }
    const gate = await hubRead(running.url, task_id, 99);
    expect(gate.status).toBe('pending_approval');
    expect(gate.publication_guidance!.by_role.human!.actions.some(a => a.fields.decision === 'approve')).toBe(true);
    const approval = gate.publication_guidance!.by_role.human!.actions.find(a => a.fields.decision === 'approve')!;
    expect(approval.references[0]!.version).toBe(gate.publication_guidance!.basis_version);
    expect(approval.fields).not.toHaveProperty('ref_version');
    await store.append(task_id, { role: 'human', content_type: 'decision', payload: { ...payload, decision: 'approve' } });
    const ended = await hubRead(running.url, task_id, 99);
    expect(ended.status).toBe('closed');
    expect(Object.values(ended.publication_guidance!.by_role).flatMap(g => g.actions).every(a => !workPhases.includes(a.phase))).toBe(true);
    const close = ended.publication_guidance!.by_role.human!.actions.find(a => a.fields.decision === 'close')!;
    expect(close).toMatchObject({ availability: 'needs_input', content_type: 'decision', effect: { next_status: 'closed', warning: null } });
    expect(close.explanation).toContain('结束任务');
    expect(close.references[0]!.version).toBe(ended.publication_guidance!.basis_version);
    await store.append(task_id, { role: 'human', content_type: 'decision', payload: { ...payload, decision: 'close' } });
    expect((await hubRead(running.url, task_id, 99)).status).toBe('closed');
  });

  it.each(['approved', 'closed'] as const)('keeps exact supported note corrections at %s across read outlets without reopening work', async status => {
    const { task_id } = await store.createTask({ title: `ended-repair-${status}`, description: '## 验收场景\n1. Actual result', creator: 'test', role: 'human', flow: 'direct' });
    if (status === 'approved') await bindLegacyFixture(store, root, task_id);
    await store.append(task_id, { role: 'executor', content_type: 'code_changes', payload });
    await store.append(task_id, { role: 'reviewer', content_type: 'review', payload: { ...payload, verdict: 'pass', ref_version: 1 } });
    await store.append(task_id, { role: 'human', content_type: 'decision', payload: { ...payload, decision: status === 'approved' ? 'approve' : 'close' } });
    // Close clears prior warnings; a subsequent role typo creates a still-live
    // note correction without changing the terminal state.
    if (status === 'closed') await store.append(task_id, { role: 'Reviewer', content_type: 'note', payload });
    const reference = status === 'approved' ? 2 : 4;
    const expected = await store.readTask(task_id);
    const guidance = expected.publication_guidance!;
    const repairs = guidance.by_role.reviewer!.actions.filter(a => a.phase === 'repair');
    // Coverage offers both the structured field and legacy body repair; scope
    // offers its own body repair. Each supported alternative remains visible.
    expect(repairs).toHaveLength(status === 'approved' ? 3 : 1);
    for (const repair of repairs) {
      expect(repair).toMatchObject({ fields: { ref_version: reference }, availability: 'needs_input', effect: { next_status: status, warning: null } });
      expect(repair.references[0]!.version).toBe(reference);
      expect(repair.references[0]!.reason.length).toBeGreaterThan(0);
      expect(repair.explanation).toContain(`v${reference}`);
      expect(repair.required_inputs.map(input => input.path)).toContain('payload.body');
    }
    expect(guidance.field_definitions['payload.ref_version']).toBeDefined();
    if (status === 'approved') expect(guidance.field_definitions['payload.exit_conditions[].evidence']).toBeDefined();
    expect(Object.values(guidance.by_role).flatMap(g => g.actions).every(a => !workPhases.includes(a.phase))).toBe(true);

    const client = new Client({ name: 'ended-guidance', version: '1' });
    const session = new HubSession(running.url);
    await client.connect(new StreamableHTTPClientTransport(new URL(`${running.url}/mcp`)) as unknown as Transport);
    try {
      const result = await client.callTool({ name: 'context.read', arguments: { task_id, since_version: 99 } });
      const direct = JSON.parse((result.content as { type: string; text: string }[]).find(c => c.type === 'text')!.text) as ReadTaskResult;
      const http = await (await fetch(`${running.url}/tasks/${task_id}/versions`)).json() as ReadTaskResult;
      const oneShot = await hubRead(running.url, task_id, 99);
      const resident = await hubReadVia(session, task_id, 99);
      const args = [path.resolve('dist/cli.js'), 'read', task_id, '--since-version', '99', '--url', running.url];
      const options = { cwd: temporary, env: { ...process.env, TUT_HUB_ROOT: temporary } };
      const cli = JSON.parse((await exec(process.execPath, [...args, '--json'], options)).stdout) as ReadTaskResult;
      for (const read of [direct, http, oneShot, resident, cli]) {
        expect(read.status).toBe(status);
        expect(read.publication_guidance).toEqual(guidance);
        expect(read.publication_options).toEqual(expected.publication_options);
      }
      const human = (await exec(process.execPath, args, options)).stdout;
      expect(human).toContain('诊断补充');
      expect(human).toContain(`v${reference}`);
    } finally { await client.close(); await session.close(); }

    const fixed = await store.append(task_id, { role: 'reviewer', content_type: 'note', payload: { ...payload, ref_version: reference,
      body: '## 超出规格的改动\n无，已核对实际变更范围。', exit_conditions: [{ id: 1, verdict: '满足', evidence: 'Checked the actual result' }] } });
    expect(fixed).toMatchObject({ status, needs_attention: false });
    expect((await store.readTask(task_id, 99)).publication_guidance!.by_role.reviewer!.actions.some(a => a.phase === 'repair')).toBe(false);
  });

  it('exposes project not-applicable guidance and keeps publication_options absent', async () => {
    await store.append('project', { role: 'human', content_type: 'note', payload });
    const result = await hubRead(running.url, 'project', 999);
    expect(result).not.toHaveProperty('publication_options');
    expect(result.publication_guidance).toMatchObject({ scope: 'project', quality: 'not_applicable', basis_version: 1, by_role: {}, field_definitions: {} });
  });

  it('changes real tools/list, CLI help and read self-descriptions from the same edited field', async () => {
    const catalog = structuredClone(COMPILED_CATALOG.catalog) as unknown as { fields: { meaning: string }[] } & RecordCatalog;
    catalog.fields[0]!.meaning = 'Edited single-source summary meaning';
    const server = createMcpServer(store, catalog);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'edited-descriptions', version: '1' });
    await client.connect(ct);
    try {
      const tool = (await client.listTools()).tools.find(t => t.name === 'context.publish')!;
      expect(tool.description).toContain(catalog.fields[0]!.meaning);
      expect(JSON.stringify(tool.inputSchema)).toContain(catalog.fields[0]!.meaning);
      expect(usageFor(catalog)).toContain(catalog.fields[0]!.meaning);
      const compiled = compileCatalog(COMPILED_CATALOG.machine, catalog);
      expect(publicationGuidance(compiled, initialRelations(compiled, 'direct')).field_definitions['payload.summary']!.meaning).toBe(catalog.fields[0]!.meaning);
    } finally { await client.close(); await server.close(); }
  });
});
