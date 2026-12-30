import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { startServer, type RunningServer } from '../../../src/app/server.js';
import { createMcpServer } from '../../../src/hub/mcp-server.js';
import { Store } from '../../../src/hub/store.js';
import { hubPublish, hubPublishIntent, hubRead, HubError } from '../../../src/core/hub-client.js';
import { COMPILED_CATALOG, describeIntentProtocol } from '../../../src/hub/catalog-protocol.js';
import { publicationGuidance } from '../../../src/hub/publication-guidance.js';
import { initialRelations } from '../../../src/hub/record-relations.js';
import { compileCatalog } from '../../../src/hub/record-catalog.js';
import { usageFor } from '../../../src/core/cli/usage.js';
import type { PublishIntentInput } from '../../../src/protocol/publish-intent.js';
import type { RecordCatalog } from '../../../src/protocol/record-catalog.js';
const exec = promisify(execFile);
const fields = { summary: 'Actual', body: 'Actual checks; no code changes.', code_changed: false, no_code_reason: 'no code changes.' };
let tmp: string, root: string, store: Store, running: RunningServer, taskId: string, catalogVersion: string;
beforeEach(async () => { tmp = mkdtempSync(path.join(os.tmpdir(), 'tut-intent-io-')); root = path.join(tmp, '.context-hub'); store = new Store(root); running = await startServer({ root, port: 0 }); taskId = (await store.createTask({ title: 'Intent outlets', description: 'd', creator: 'test', role: 'human', flow: 'direct' })).task_id; catalogVersion = (await store.readTask(taskId)).publication_guidance!.catalog_version; });
afterEach(async () => { await running?.close(); rmSync(tmp, { recursive: true, force: true }); });
const request = (extra: Partial<PublishIntentInput> = {}): PublishIntentInput => ({ task_id: taskId, role: 'executor', intent: 'deliver', fields, expected_version: 0, catalog_version: catalogVersion, ...extra });
const cli = (args: string[]) => exec(process.execPath, [path.resolve('dist/cli.js'), ...args, '--url', running.url], { cwd: tmp, env: { ...process.env, TUT_HUB_ROOT: tmp } });
const bytes = () => Object.fromEntries(readdirSync(path.join(root, 'tasks', taskId)).sort().map(n => [n, readFileSync(path.join(root, 'tasks', taskId, n), 'utf8')]));

describe('intent MCP and CLI contracts', () => {
  it('uses the real MCP client, assembles the envelope and returns structured zero-write errors', async () => {
    expect(await hubPublishIntent(running.url, request())).toMatchObject({ version: 1, status: 'reviewing', resolved: { content_type: 'code_changes' } });
    const read = await hubRead(running.url, taskId);
    expect(read.versions[0]!.payload).toEqual({ summary: fields.summary, body: fields.body });
    try { await hubPublishIntent(running.url, request()); throw new Error('expected failure'); }
    catch (e) { expect(e).toBeInstanceOf(HubError); expect(e).toMatchObject({ code: 'VERSION_CONFLICT', details: { observed_version: 1, field: 'expected_version', candidates: expect.any(Array) } }); }
    expect((await hubRead(running.url, taskId)).versions).toHaveLength(1);
  });

  it('reports missing inputs with stable code and field through raw MCP, without stripping conflicts', async () => {
    const server = createMcpServer(store), client = new Client({ name: 'intent-raw', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
    try {
      for (const [args, code] of [[{}, 'MISSING_INPUTS'], [{ task_id: taskId }, 'MISSING_INPUTS'], [{ ...request(), content_type: 'note' }, 'INPUT_CONFLICT'], [{ ...request(), fields: { ...fields, ref_version: 1 } }, 'INPUT_CONFLICT']] as const) {
        const result = await client.callTool({ name: 'context.publish_intent', arguments: args });
        expect(result.isError).toBe(true);
        const text = (result.content as { text: string }[])[0]!.text;
        expect(text).toMatch(new RegExp(`^${code}:`));
        expect(JSON.parse(text.slice(text.indexOf('\n') + 1))).toMatchObject({ code, field: expect.any(String), observed_version: 0, candidates: expect.any(Array) });
      }
      expect((await store.readTask(taskId)).versions).toEqual([]);
    } finally { await client.close(); await server.close(); }
  });

  it('publishes by built CLI with mutually exclusive modes and forwards errors without fallback', async () => {
    const first = await cli(['publish', taskId, '--role', 'executor', '--intent', 'deliver', '--summary', fields.summary, '--body', fields.body, '--code-changed', 'false', '--no-code-reason', fields.no_code_reason,
      '--expected-version', '0', '--catalog-version', catalogVersion]);
    expect(JSON.parse(first.stdout)).toMatchObject({ version: 1, resolved: { content_type: 'code_changes' } });
    await expect(cli(['publish', taskId, '--role', 'executor', '--intent', 'deliver', '--content-type', 'note', '--summary', 's', '--body', 'b', '--expected-version', '1', '--catalog-version', catalogVersion])).rejects.toMatchObject({ stderr: expect.stringContaining('mutually exclusive') });
    await expect(cli(['publish', taskId, '--role', 'reviewer', '--intent', 'evaluate', '--summary', 's', '--body', 'b', '--expected-version', '1', '--catalog-version', catalogVersion])).rejects.toMatchObject({ stderr: expect.stringContaining('MISSING_INPUTS') });
    const exitFile = path.join(tmp, 'exit.json');
    writeFileSync(exitFile, JSON.stringify([{ id: 1, verdict: '满足', evidence: 'Actual evidence', extension: { retained: true } }]));
    const assessed = await cli(['publish', taskId, '--role', 'reviewer', '--intent', 'evaluate', '--outcome', 'pass', '--summary', 'Checked', '--body', 'Actual evidence', '--exit-conditions-file', exitFile,
      '--expected-version', '1', '--catalog-version', catalogVersion]);
    expect(JSON.parse(assessed.stdout)).toMatchObject({ version: 2, resolved: { ref_version: 1, content_type: 'review' } });
    const read = await hubRead(running.url, taskId);
    expect(read.versions).toHaveLength(2);
    expect(read.versions[1]!.payload.exit_conditions).toEqual(JSON.parse(await import('node:fs/promises').then(fs => fs.readFile(exitFile, 'utf8'))));
  });

  it.each(['待填写', 'TODO'])('rejects placeholder commits %j through MCP and CLI with zero writes, preserving valid and explicit publishing', async placeholder => {
    const commits = ['abc123', placeholder];
    const before = bytes();
    await expect(hubPublishIntent(running.url, request({ fields: { summary: 'Actual', body: 'Executed real checks', code_changed: true, commits } }))).rejects.toMatchObject({
      code: 'MISSING_INPUTS', details: { field: 'fields.commits', missing_inputs: ['fields.commits'], observed_version: 0, catalog_version: catalogVersion, candidates: expect.any(Array) },
    });
    expect(bytes()).toEqual(before);
    const args = ['publish', taskId, '--role', 'executor', '--summary', 'Actual', '--body', 'Executed real checks'];
    await expect(cli([...args, '--intent', 'deliver', '--code-changed', 'true', '--commits', commits.join(','), '--expected-version', '0', '--catalog-version', catalogVersion])).rejects.toMatchObject({
      stderr: expect.stringMatching(/MISSING_INPUTS[\s\S]*fields\.commits|fields\.commits[\s\S]*MISSING_INPUTS/u),
    });
    expect(bytes()).toEqual(before);
    const unchanged = await hubRead(running.url, taskId);
    expect(unchanged.versions).toEqual([]);
    expect(unchanged.publication_guidance!.basis_version).toBe(0);
    const valid = await cli([...args, '--intent', 'deliver', '--code-changed', 'true', '--commits', 'abc123', '--expected-version', '0', '--catalog-version', catalogVersion]);
    expect(JSON.parse(valid.stdout)).toMatchObject({ version: 1 });
    expect(await hubPublish(running.url, { task_id: taskId, role: 'executor', content_type: 'code_changes', payload: { summary: 'Actual', body: 'Executed real checks', commits } })).toMatchObject({ version: 2 });
    expect(JSON.parse((await cli([...args, '--content-type', 'code_changes', '--commits', commits.join(',')])).stdout)).toMatchObject({ version: 3 });
    const records = (await hubRead(running.url, taskId)).versions;
    expect(records[0]!.payload.commits).toEqual(['abc123']);
    expect(records[1]!.payload.commits).toEqual(commits);
    expect(records[2]!.payload.commits).toEqual(commits);
  });

  it.each([{ toString: 0 }, { toString: null, valueOf: null }].map(role => ({ role })))('returns role diagnostics for raw MCP JSON %j without writing', async ({ role }) => {
    await store.append(taskId, { role: 'architect', content_type: 'note', payload: { summary: 'Prior evidence', body: 'Existing task history' } });
    const before = bytes();
    const server = createMcpServer(store), client = new Client({ name: 'intent-role-shape', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
    try {
      const result = await client.callTool({ name: 'context.publish_intent', arguments: { ...request(), role, expected_version: 1 } });
      expect(result.isError).toBe(true);
      const text = (result.content as { text: string }[])[0]!.text;
      expect(text).toMatch(/^INPUT_CONFLICT:/u);
      expect(text).not.toMatch(/INTERNAL_ERROR|TypeError/u);
      expect(JSON.parse(text.slice(text.lastIndexOf('\n') + 1))).toMatchObject({
        code: 'INPUT_CONFLICT', field: 'role', observed_version: 1, catalog_version: catalogVersion, candidates: [],
      });
      await expect(hubPublishIntent(running.url, request({ role: role as unknown as string, expected_version: 1 }))).rejects.toMatchObject({
        code: 'INPUT_CONFLICT', details: { field: 'role', observed_version: 1, catalog_version: catalogVersion, candidates: [] },
      });
      expect(bytes()).toEqual(before);
      const unchanged = await store.readTask(taskId);
      expect(unchanged.versions).toHaveLength(1);
      expect(unchanged.publication_guidance!.basis_version).toBe(1);
    } finally { await client.close(); await server.close(); }
  });

  it('fails locally for unreadable/invalid extra fields without advancing the log', async () => {
    const file = path.join(tmp, 'fields.json'); writeFileSync(file, '{bad');
    const args = ['publish', taskId, '--role', 'executor', '--intent', 'deliver', '--summary', 's', '--body', 'b', '--fields-file', file, '--expected-version', '0', '--catalog-version', catalogVersion];
    await expect(cli(args)).rejects.toHaveProperty('code');
    writeFileSync(file, '{"summary":"duplicate"}');
    await expect(cli(args)).rejects.toMatchObject({ stderr: expect.stringContaining('duplicate author field') });
    expect((await store.readTask(taskId)).versions).toEqual([]);
  });

  it('keeps explicit MCP and CLI inputs open when the same intent-style substantive input cannot be constructed', async () => {
    await expect(hubPublishIntent(running.url, request({ role: 'reviewer', intent: 'evaluate', outcome: 'nonsense', fields: { summary: 's', body: 'b' } }))).rejects.toMatchObject({ code: 'NOT_APPLICABLE' });
    const explicit = await hubPublish(running.url, { task_id: taskId, role: 'reviewer', content_type: 'review', payload: { summary: 's', body: 'b', verdict: 'nonsense' } });
    expect(explicit).toMatchObject({ version: 1, needs_attention: true });
    const cliExplicit = await cli(['publish', taskId, '--role', 'mystery', '--content-type', 'strange', '--summary', 's', '--body', 'b']);
    expect(JSON.parse(cliExplicit.stdout)).toMatchObject({ version: 2, needs_attention: true });
    expect((await store.readTask(taskId)).versions.map(v => [v.role, v.content_type, v.payload.verdict])).toEqual([['reviewer', 'review', 'nonsense'], ['mystery', 'strange', undefined]]);
  });

  it('retains raw exit_conditions JSON including special own keys in both write modes', async () => {
    const raw = JSON.parse('{"__proto__":{"kept":true},"extension":3}') as unknown;
    await hubPublishIntent(running.url, request());
    const result = await hubPublishIntent(running.url, request({ expected_version: 1, role: 'reviewer', intent: 'evaluate', outcome: 'pass', fields: { summary: 's', body: 'b', exit_conditions: raw } }));
    expect(result.version).toBe(2);
    expect((await store.readTask(taskId)).versions[1]!.payload.exit_conditions).toEqual(raw);
  });

  it('derives request schema descriptions, tool text, CLI help and read fields from edited catalog facts', async () => {
    const edited = structuredClone(COMPILED_CATALOG.catalog) as unknown as RecordCatalog & { fields: { meaning: string }[]; intent_parameters: { meaning: string }[] };
    edited.fields[0]!.meaning = 'One edited author meaning'; edited.intent_parameters[2]!.meaning = 'One edited intent meaning';
    const server = createMcpServer(store, edited), client = new Client({ name: 'intent-description', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st); await client.connect(ct);
    try {
      const tool = (await client.listTools()).tools.find(t => t.name === 'context.publish_intent')!;
      for (const meaning of [edited.fields[0]!.meaning, edited.intent_parameters[2]!.meaning]) {
        expect(tool.description).toContain(meaning); expect(usageFor(edited)).toContain(meaning); expect(describeIntentProtocol(edited).text).toContain(meaning);
      }
      expect(JSON.stringify(tool.inputSchema)).toContain(edited.intent_parameters[2]!.meaning);
      expect(JSON.stringify(tool.inputSchema)).toContain(edited.fields[0]!.meaning);
      const compiled = compileCatalog(COMPILED_CATALOG.machine, edited);
      expect(publicationGuidance(compiled, initialRelations(compiled, 'direct')).field_definitions['payload.summary']!.meaning).toBe(edited.fields[0]!.meaning);
    } finally { await client.close(); await server.close(); }
  });

  it('reports unsupported on a real old Hub and never calls its explicit publish tool', async () => {
    let calls = 0;
    const transports = new Set<StreamableHTTPServerTransport>();
    const old = createServer(async (req, res) => {
      if (req.url === '/identity') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ workflow_protocol_version: 1, hub_root: tmp })); return; }
      if (req.url === '/state') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ workflow_protocol_version: 1, hub_root: tmp, tasks: [] })); return; }
      if (req.method !== 'POST') { res.writeHead(405).end(); return; }
      const server = new McpServer({ name: 'old-hub', version: '0' });
      server.registerTool('context.publish', { inputSchema: {} }, async () => { calls++; return { content: [{ type: 'text', text: '{}' }] }; });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined } as unknown as ConstructorParameters<typeof StreamableHTTPServerTransport>[0]);
      transports.add(transport); res.on('close', () => { transports.delete(transport); void transport.close(); });
      await server.connect(transport as unknown as Transport); await transport.handleRequest(req, res);
    });
    await new Promise<void>(resolve => old.listen(0, '127.0.0.1', resolve));
    const address = old.address() as { port: number };
    try {
      await expect(hubPublishIntent(`http://127.0.0.1:${address.port}`, request())).rejects.toMatchObject({ code: 'INTENT_UNSUPPORTED' });
      const result = await exec(process.execPath, [path.resolve('dist/cli.js'), 'publish', taskId, '--role', 'executor', '--intent', 'deliver', '--summary', 's', '--body', 'b', '--expected-version', '0', '--catalog-version', catalogVersion, '--url', `http://127.0.0.1:${address.port}`], { cwd: tmp }).catch(e => e as { stderr: string });
      expect(result.stderr).toContain('INTENT_UNSUPPORTED'); expect(calls).toBe(0);
    } finally { await Promise.all([...transports].map(t => t.close())); await new Promise<void>(resolve => old.close(() => resolve())); }
  });
});
