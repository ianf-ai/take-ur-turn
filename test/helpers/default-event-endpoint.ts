import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Isolate the OS transport of default-endpoint child tests. Product code still
 * selects its own port/URL without overrides; observations pin those selections.
 * The real socket and fetch run on a fixture-owned port, including EADDRINUSE.
 * No product module, response, error or polling behavior is replaced.
 */
export function isolateDefaultEventEndpoint(directory: string, port: number) {
  const preload = path.join(directory, "default-event-endpoint.mjs");
  const observations = path.join(directory, "default-event-endpoint.jsonl");
  writeFileSync(observations, "");
  writeFileSync(preload, `
    import { Server } from 'node:net';
    import { appendFileSync } from 'node:fs';
    const record = observation => appendFileSync(${JSON.stringify(observations)}, JSON.stringify(observation) + '\\n');
    const listen = Server.prototype.listen;
    Server.prototype.listen = function (...args) {
      record({ kind: 'listen', port: args[0], host: args[1] });
      // Fail closed if the listener contract changes, never bind a rig port.
      if (args[0] !== 3002 || args[1] !== '127.0.0.1') throw new Error('unexpected event listener endpoint');
      args[0] = ${port};
      return Reflect.apply(listen, this, args);
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = function (input, init) {
      const url = String(input);
      if (new URL(url).pathname === '/agent-event') {
        record({ kind: 'fetch', url });
        if (url !== 'http://127.0.0.1:3002/agent-event') throw new Error('unexpected event producer endpoint');
        input = 'http://127.0.0.1:${port}/agent-event';
      }
      return realFetch(input, init);
    };
  `);
  return {
    nodeArgs: ["--import", pathToFileURL(preload).href],
    observations: (): Array<{ kind: string; port?: number; host?: string; url?: string }> =>
      readFileSync(observations, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)),
  };
}
