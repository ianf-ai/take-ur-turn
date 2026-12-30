/** Pre-switch fixture preparation only. Production migration uses Store. */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Store } from '../../src/hub/store.js';
export async function bindLegacyFixture(store: Store, root: string, taskId: string): Promise<void> {
  const file = path.join(root, 'tasks', taskId, 'meta.json');
  const meta = JSON.parse(await readFile(file, 'utf8'));
  delete meta.workflow_snapshot;
  delete meta.workflow_snapshot_ref;
  await writeFile(file, JSON.stringify(meta));
  const result = await store.freezeExisting();
  if (result.failed.length) throw new Error(JSON.stringify(result.failed));
}
