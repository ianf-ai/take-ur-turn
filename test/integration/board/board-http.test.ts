import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import os from "node:os";
import { spawn } from "node:child_process";
import { FixtureReaper } from "../../helpers/fixture-reaper.js";
import { BOARD_HTML } from "../../../src/core/board/board.js";
import { hubList } from "../../../src/core/hub-client.js";
import { startServer, type RunningServer } from "../../../src/app/server.js";
import { Store, type TaskListEntry } from "../../../src/hub/store.js";
import { boardV2App, ok } from "../../helpers/kibitz-browser.js";
let root: string, tmp: string, running: RunningServer, store: Store;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "tut-board-http-")); root = path.join(tmp, ".context-hub");
  store = new Store(root);
  await store.createTask({ title: "board task", description: "board test", creator: "test", role: "executor" });
  running = await startServer({ root, port: 0 });
});
afterEach(async () => { await running?.close(); await rm(tmp, { recursive: true, force: true }); });
it("serves packaged page and run projection with GET/HEAD, cache and method discipline", async () => {
  const before = await readdir(root);
  for (const endpoint of ["/board", "/runs"]) {
    const get = await fetch(running.url + endpoint);
    expect(get.status).toBe(200); expect(get.headers.get("cache-control")).toBe("no-store");
    const head = await fetch(running.url + endpoint, { method: "HEAD" });
    expect(head.status).toBe(200); expect(head.headers.get("content-type")).toBe(get.headers.get("content-type"));
    expect(head.headers.get("cache-control")).toBe("no-store"); expect(await head.text()).toBe("");
    const post = await fetch(running.url + endpoint, { method: "POST" });
    expect(post.status).toBe(405); expect(post.headers.get("allow")).toBe("GET, HEAD");
    const forbidden = await new Promise<number | undefined>((resolve, reject) => {
      http.get(running.url + endpoint, { headers: { Host: "example.com" } }, res => { res.resume(); resolve(res.statusCode); }).on("error", reject);
    });
    expect(forbidden).toBe(403);
  }
  const runs = await (await fetch(running.url + "/runs")).json();
  const state = await (await fetch(running.url + "/state")).json() as { hub_root: string };
  expect(runs).toEqual({ hub_root: state.hub_root, runs: [] });
  expect(await readdir(root)).toEqual(before);
  expect((await fetch(running.url + "/board/other")).status).toBe(404);
  expect(await (await fetch(running.url + "/board")).text()).toBe(BOARD_HTML);
});
it('renders a closed task history as done beside a real approval and static transition labels', async () => {
  // close is absorbing; a later reject preserves a real warning and human
  // waiting field. The board must still honor the frozen terminal property.
  await store.append('board-task',{role:'human',content_type:'decision',payload:{summary:'close',body:'closed',decision:'close'}});
  await store.append('board-task',{role:'human',content_type:'decision',payload:{summary:'late reject',body:'rejected after close',decision:'reject'}});
  const approval=await store.createTask({title:'Real approval',description:'approval fixture',creator:'test',role:'human',flow:'direct'});
  await store.append(approval.task_id,{role:'executor',content_type:'code_changes',payload:{summary:'implementation',body:'delivered'}});
  await store.append(approval.task_id,{role:'reviewer',content_type:'review',payload:{summary:'pass',body:'reviewed',verdict:'pass'}});
  const open=await store.createTask({title:'Open implementation',description:'arrow fixture',creator:'test',role:'human',flow:'direct'});
  const defaultFlow=await store.createTask({title:'Default full flow',description:'default flow arrow',creator:'test',role:'human'});
  const state=await (await fetch(running.url+'/state?include=closed')).json() as { hub_root:string; tasks:TaskListEntry[] };
  expect(state.tasks.find(t=>t.task_id==='board-task')).toMatchObject({status:'closed',needs_attention:true,waiting_for:'human',state_properties:{kind:'closed',terminal:true,human_gate:false}});
  const edge=state.tasks.find(t=>t.task_id===open.task_id)!.workflow_edges!.find(e=>e.to==='reviewing');
  expect(edge).toMatchObject({position:'implementing',to_properties:{kind:'assessment',terminal:false,human_gate:false}});
  expect(state.tasks.find(t=>t.task_id===defaultFlow.task_id)!.workflow_edges).toContainEqual(expect.objectContaining({position:'designing',to:'implementing',to_properties:expect.objectContaining({kind:'implementation'})}));
  vi.useFakeTimers();
  const app=boardV2App(async(url:string)=>ok(url.startsWith('/state')?state:url==='/runs'?{hub_root:state.hub_root,runs:[]}:url==='/hubs'?[]:{schema_version:1,rounds:[]}));
  try {
    await vi.advanceTimersByTimeAsync(0);
    const rail=app.elements.get('state-rail')!;
    const button=(key:string)=>rail.all().find(n=>n.dataset.bucket===key)!;
    expect(button('done').children.at(-1)!.text()).toBe('1');
    expect(button('needs-human').children.at(-1)!.text()).toBe('1');
    expect(rail.children.map(n=>n.dataset.bucket??n.text())).toEqual(['designing','↓','implementing','↓ ↑ fail_code','reviewing','↓ pass','needs-human','↓ approve','done']);
    expect(app.all().some(n=>n.tagName==='svg')).toBe(false);
    button('done').dispatch('click');expect(app.elements.get('rows')!.text()).toContain('board task');
    button('needs-human').dispatch('click');expect(app.elements.get('rows')!.text()).toContain('Real approval');expect(app.elements.get('rows')!.text()).not.toContain('board task');
  } finally { app.stop();vi.useRealTimers(); }
});
it("returns failures honestly, preserves healthy neighbors and never writes task/meta/log", async () => {
  await mkdir(path.join(root, "runs"));
  for (const id of ["healthy", "bad"]) await mkdir(path.join(root, "runs", id));
  const file = path.join(root, "runs", "healthy", "meta.json");
  const startedAt = new Date().toISOString();
  const bytes = JSON.stringify({ run_id: "healthy", pid: process.pid, pgid: process.pid, status: "running", argv: ["node"], started_at: startedAt });
  await writeFile(file, bytes); await writeFile(path.join(root, "runs", "healthy", "log"), "tail");
  const append = vi.spyOn(Store.prototype, "append");
  try {
    const before = await store.readTask("board-task");
    const body = await (await fetch(running.url + "/runs")).json() as { runs: unknown[] };
    expect(body.runs).toHaveLength(2); expect(body.runs[0]).toMatchObject({ run_id: "healthy", degraded: false, started_at: startedAt });
    expect(body.runs[1]).toMatchObject({ run_id: "bad", degraded: true });
    expect(await readFile(file, "utf8")).toBe(bytes); expect(await store.readTask("board-task")).toEqual(before);
    expect(append).not.toHaveBeenCalled();
  } finally { append.mockRestore(); }
  await rm(path.join(root, "runs"), { recursive: true }); await writeFile(path.join(root, "runs"), "invalid");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try { expect((await fetch(running.url + "/runs")).status).toBe(500); } finally { log.mockRestore(); }
});

it("wires board, runs, discovery, kibitz and MCP through the built CLI listener", async () => {
  const reaper = new FixtureReaper();
  const child = reaper.track(spawn(process.execPath, [path.resolve("dist/cli.js"), "serve", "--port", "0", "--root", root], {
    stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TUT_POWER_SESSION: "" },
  }));
  let output = "", errors = "";
  child.stderr.on("data", chunk => { errors += String(chunk); });
  try {
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error(`CLI listener did not start: ${errors}`)), 10_000);
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.once("exit", code => { clearTimeout(timer); reject(Error(`CLI exited ${code}: ${errors}`)); });
      child.stdout.on("data", chunk => {
        output += String(chunk);
        const match = output.match(/http:\/\/127\.0\.0\.1:\d+/);
        if (match) { clearTimeout(timer); resolve(match[0]); }
      });
    });
    expect(await (await fetch(url + "/board")).text()).toBe(BOARD_HTML);
    expect(await (await fetch(url + "/runs")).json()).toMatchObject({ runs: [] });
    expect(await (await fetch(url + "/hubs")).json()).toContainEqual(expect.objectContaining({ url, is_self: true }));
    expect((await fetch(url + "/tasks/board-task/versions")).status).toBe(200);
    // An absent sidecar reaches the usage route and keeps its original 404.
    const usage = await fetch(url + "/tasks/board-task/usage");
    expect(usage.status).toBe(404);
    expect(await usage.json()).toEqual({ error: "usage not found" });
    expect(await hubList(url)).toMatchObject({ tasks: expect.arrayContaining([expect.objectContaining({ task_id: "board-task" })]) });
  } finally { await reaper.reap(); }
});
