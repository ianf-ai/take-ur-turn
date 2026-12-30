/** Production HTTP assembly for Hub records and shared observation routes. */
import path from "node:path";
import { createRequestHandler as createHubRequestHandler, type RequestHandler } from "../hub/http.js";
import type { Store } from "../hub/store.js";
import { canonicalRoot } from "../core/rig/discovery.js";
import { createObservationHandler } from "../core/board/http.js";

export function createRequestHandler({ store, root }: { store: Store; root: string }): RequestHandler {
  const hubRoot = canonicalRoot(path.dirname(path.resolve(root)));
  const readRoutes = createObservationHandler({ store, root, hubRoot });
  return createHubRequestHandler({ store, root, hubRoot, readRoutes });
}
