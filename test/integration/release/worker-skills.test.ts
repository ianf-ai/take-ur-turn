import { roleSkillPath } from '../../../src/hub/role-catalog.js';
import { afterAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const cwd = mkdtempSync(path.join(os.tmpdir(), 'tut-worker-delivery-'));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

describe('runtime worker skill delivery', () => {
  for (const role of ['architect', 'executor', 'reviewer']) {
    it(`prints the complete ${role} file from an unrelated working directory`, () => {
      const output = execFileSync(process.execPath, [path.join(root, 'dist/cli.js'), 'skill', role], { cwd });
      expect(output.equals(readFileSync(roleSkillPath(role)))).toBe(true);
    });
  }
  it('retires the shared runtime file', () => {
    expect(existsSync(path.join(path.dirname(roleSkillPath('executor')), 'common.md'))).toBe(false);
  });
});
