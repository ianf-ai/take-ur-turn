/** Raw 0.9.2 disk fixtures; production writes must go through Store. */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ContextRecord } from '../../src/protocol/types.js';

export async function seedPreSnapshotTasks(root: string) {
  const originals = new Map<string, string>();
  const tasks: { id: string; flow?: string; steps: [string, string, Record<string, unknown>][] }[] = [
    { id: 'legacy-full', flow: 'full', steps: [
      ['architect', 'design', {}], ['executor', 'code_changes', {}],
      ['reviewer', 'review', { verdict: 'pass', ref_version: 2 }], ['human', 'decision', { decision: 'approve' }],
    ] },
    { id: 'legacy-direct', flow: 'direct', steps: [
      ['executor', 'code_changes', {}], ['reviewer', 'review', { verdict: 'fail_code', ref_version: 1 }],
      ['executor', 'revision', { ref_version: 2 }],
    ] },
    { id: 'legacy-design', flow: 'design', steps: [['architect', 'design', {}]] },
    { id: 'legacy-solo', flow: 'solo', steps: [
      ['executor', 'code_changes', {}], ['human', 'decision', { decision: 'reject' }],
      ['executor', 'revision', { ref_version: 2 }],
    ] },
    { id: 'legacy-default', steps: [['architect', 'design', {}]] },
    { id: 'legacy-corrupt', flow: 'full', steps: [] },
  ];
  for (const task of tasks) {
    const dir = path.join(root, 'tasks', task.id);
    await mkdir(dir, { recursive: true });
    const records: ContextRecord[] = task.steps.map(([role, content_type, payload], index) => ({
      version: index + 1, task_id: task.id, role, content_type,
      timestamp: `2026-01-01T00:00:0${index}.000Z`, tut_version: '0.9.2',
      payload: { summary: 'legacy record', body: 'Original task evidence.', ...payload },
    }));
    for (const record of records) {
      const file = path.join(dir, `v${String(record.version).padStart(3, '0')}.${record.content_type}.json`);
      const bytes = JSON.stringify(record, null, 2) + '\n';
      await writeFile(file, bytes); originals.set(file, bytes);
    }
    if (task.id === 'legacy-corrupt') {
      const file = path.join(dir, 'v001.note.json');
      const bytes = '{ intentionally damaged record\n';
      await writeFile(file, bytes); originals.set(file, bytes);
    }
    await writeFile(path.join(dir, 'meta.json'), JSON.stringify({
      task_id: task.id, title: task.id, description: 'Legacy task scope.', flow: task.flow,
      creator: 'human', role: 'human', version: task.id === 'legacy-corrupt' ? 1 : records.length,
      created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-02T00:00:00.000Z',
      cast: { executor: 'pi' }, checkout: { kind: 'current' },
    }, null, 2) + '\n');
  }
  return { ids: tasks.map(task => task.id), originals };
}
