/** Read-only board, run and task observation routes, composed by app/http. */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Store } from "../../hub/store.js";
import { RunReadStore } from "../run/read-store.js";
import { discoverHubs, type DiscoveredHub } from "../rig/discovery.js";
import { handleKibitzRead } from "./kibitz-http.js";
import { BOARD_HTML } from "./board.js";

export function createObservationHandler({ store, root, hubRoot }: {
  store: Store;
  root: string;
  hubRoot: string;
}): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  const runStore = new RunReadStore(root);
  let hubDiscovery: Promise<DiscoveredHub[]> | undefined;

  function sendJson(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  }

  async function handleHubs(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      // Share in-flight scans between tabs; never use a request Host as a probe target.
      hubDiscovery ??= discoverHubs().finally(() => { hubDiscovery = undefined; });
      const hubs = await hubDiscovery;
      const port = req.socket.localPort!;
      const self = { url: `http://127.0.0.1:${port}`, hub_root: hubRoot, port };
      const all = [...hubs.filter(hub => hub.port !== port), self].sort((a, b) => a.port - b.port);
      sendJson(res, 200, all.map(hub => ({ ...hub, is_self: hub.port === port })));
    } catch {
      sendJson(res, 200, []);
    }
  }

  return async (req, res) => {
    if (await handleKibitzRead(req, res, { store, runStore })) return true;
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;

    if (pathname === "/runs" || pathname === "/board" || pathname === "/hubs") {
      res.setHeader("Cache-Control", "no-store");
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.setHeader("Allow", "GET, HEAD");
        sendJson(res, 405, { error: "method not allowed: use GET or HEAD" });
        return true;
      }
      if (pathname === "/hubs") {
        await handleHubs(req, res);
      } else if (pathname === "/board") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(req.method === "HEAD" ? undefined : BOARD_HTML);
      } else {
        const runs = await runStore.snapshot();
        sendJson(res, 200, { hub_root: hubRoot, runs });
      }
      return true;
    }

    return false;
  };
}
