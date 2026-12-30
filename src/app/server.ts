/** Production listener assembly; lifecycle remains owned by the Hub server. */
import { startServer as startHubServer, type StartServerOptions, type RunningServer } from "../hub/server.js";
import { createRequestHandler } from "./http.js";
export type { StartServerOptions, RunningServer } from "../hub/server.js";

export function startServer(options: StartServerOptions): Promise<RunningServer> {
  return startHubServer(options, createRequestHandler);
}
