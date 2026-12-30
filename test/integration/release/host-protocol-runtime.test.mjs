import { roleSkillPath } from '../../../dist/hub/role-catalog.js';
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, readdirSync, readFileSync, writeFileSync, rmSync, symlinkSync, existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { renderHostSkill } from '../../../dist/skill-engine/host-skill.js';
import { FOLD_MACHINE } from '../../../dist/hub/publication-protocol.js';
import { waitingFor } from '../../../dist/hub/fold-rules.js';
import { HOST_VOCABULARY } from '../../../dist/core/cli/builtin-host-skill.js';
import { RECORD_CATALOG } from '../../../dist/hub/record-catalog-data.js';
import { BUILTIN_MACHINE_DIR, HOST_SKILL_DIR, MACHINE_FILES, packageRoot as ROOT } from '../../../dist/hub/builtin-machine.js';

const attention = Object.fromEntries(Object.keys(FOLD_MACHINE.waiting).map(status => [status, waitingFor(status, true)]));
const render = handwritten => renderHostSkill(handwritten, FOLD_MACHINE, HOST_VOCABULARY, attention, RECORD_CATALOG);

const directories = [];
after(() => directories.forEach(dir => rmSync(dir, { recursive: true, force: true })));
function temporary(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix)); directories.push(dir); return dir;
}
function fixture() {
  const dir = temporary('tut-host-runtime-');
  for (const tree of ['src', BUILTIN_MACHINE_DIR.split('/')[0], HOST_SKILL_DIR, 'scripts', 'dist']) cpSync(path.join(ROOT, tree), path.join(dir, tree), { recursive: true });
  for (const name of ['package.json', 'package-lock.json', 'tsconfig.json']) cpSync(path.join(ROOT, name), path.join(dir, name));
  symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  return dir;
}
const hostFile = root => path.join(root, HOST_SKILL_DIR, 'host.md');
const run = (root, args) => spawnSync(process.execPath, args, { cwd: root, env: { ...process.env, npm_config_cache: path.join(root, '.npm-cache') }, encoding: 'utf8', timeout: 60_000, maxBuffer: 2 * 1024 * 1024 });
const npmPath = process.env.npm_execpath ?? (process.env.PATH ?? '').split(path.delimiter).flatMap(dir => {
  const candidates = [path.join(dir, 'npm'), path.join(dir, 'node_modules/npm/bin/npm-cli.js')];
  return candidates.filter(existsSync).map(file => realpathSync(file)).filter(file => file.endsWith('npm-cli.js'));
})[0];
if (!npmPath) throw Error('Cannot locate npm-cli.js; run this test via npm test');

describe('Host runtime skill delivery', () => {
  it('appends the same three cards deterministically, preserves handwritten bytes and resolves outside the checkout', () => {
    const before = readFileSync(hostFile(ROOT), 'utf8');
    const cards = readFileSync(new URL('../../core/hub/host-protocol.snapshot.md', import.meta.url), 'utf8');
    assert.equal(render(''), cards);
    assert.equal(render(before), before + '\n' + cards);
    assert.equal(render(before), render(before));
    assert.equal(render('# Custom handwriting'), '# Custom handwriting\n\n' + cards);
    assert.equal((cards.match(/^### /gm) ?? []).length, 3);
    assert.doesNotMatch(before, /GENERATED HOST PROTOCOL|Host protocol inputs sha256:|## 机器生成的 Host 协议/);
    const cli = run(temporary('tut-host-cwd-'), [path.join(ROOT, 'dist/cli.js'), 'skill', 'host']);
    assert.equal(cli.status, 0, cli.stderr); assert.equal(cli.stderr, '');
    assert.equal(cli.stdout, before + '\n' + render(''));
    assert.equal(readFileSync(hostFile(ROOT), 'utf8'), before);
  });

  it('ignores old rules and builds and packs frozen cards without regenerating Host text', () => {
    const root = fixture(), rules = path.join(root, 'src/hub/fold-rules.ts');
    const before = readFileSync(hostFile(root), 'utf8');
    const source = readFileSync(rules, 'utf8');
    const mutated = source.replace(/(recordRule\('reject-revise'\)[^\n]*to: )'revising'/, "$1'approved'");
    assert.notEqual(mutated, source, 'mutation must actually change the rule table');
    writeFileSync(rules, mutated);
    const build = run(root, [npmPath, 'run', 'build']);
    assert.equal(build.status, 0, build.stderr);
    const unchanged = run(root, ['dist/cli.js', 'skill', 'host']);
    assert.equal(unchanged.status, 0, unchanged.stderr);
    assert.equal(unchanged.stdout, render(before), 'live legacy rule edits must not change frozen cards');
    const frozenFile = path.join(root, BUILTIN_MACHINE_DIR, MACHINE_FILES.legacy);
    const frozen = JSON.parse(readFileSync(frozenFile, 'utf8'));
    frozen.rules.find(rule => rule.id === 'reject-revise').to = 'approved';
    writeFileSync(frozenFile, JSON.stringify(frozen));
    const rebuild = run(root, [npmPath, 'run', 'build']);
    assert.equal(rebuild.status, 0, rebuild.stderr);
    const cli = run(root, ['dist/cli.js', 'skill', 'host']);
    assert.equal(cli.status, 0, cli.stderr);
    assert.notEqual(cli.stdout, render(before));
    assert.ok(cli.stdout.includes('进入已验收（approved）；'));
    assert.ok(!cli.stdout.split('### 人的动作、条件与警告')[1].includes('进入修订中（revising）'));
    assert.equal(readFileSync(hostFile(root), 'utf8'), before);
    const destination = temporary('tut-host-pack-');
    const pack = run(root, [npmPath, 'pack', '--pack-destination', destination]);
    assert.equal(pack.status, 0, pack.stderr);
    const tarballs = readdirSync(destination).filter(name => name.endsWith('.tgz'));
    assert.equal(tarballs.length, 1);
    const extract = spawnSync('tar', ['-xzf', path.join(destination, tarballs[0]), '-C', destination], { encoding: 'utf8' });
    assert.equal(extract.status, 0, extract.stderr);
    const installed = path.join(destination, 'package');
    assert.equal(readFileSync(hostFile(installed), 'utf8'), before);
    for (const missing of ['internal', 'src', 'scripts/release/render-host-protocol.mjs']) assert.equal(existsSync(path.join(installed, missing)), false);
    // Runtime dependencies only: no compiler, generator, network or Hub needed.
    const modules = path.join(installed, 'node_modules');
    cpSync(path.join(ROOT, 'node_modules'), modules, { recursive: true, filter: file => !/(?:^|[/\\])(?:typescript|vitest|@vitest|@types)(?:[/\\]|$)/.test(file) });
    const unpacked = run(destination, [path.join(installed, 'dist/cli.js'), 'skill', 'host']);
    assert.equal(unpacked.status, 0, unpacked.stderr); assert.equal(unpacked.stdout, cli.stdout);
    for (const role of ['architect', 'executor', 'reviewer']) {
      const worker = run(destination, [path.join(installed, 'dist/cli.js'), 'skill', role]);
      assert.equal(worker.status, 0, worker.stderr);
      assert.equal(worker.stdout, readFileSync(roleSkillPath(role), 'utf8'));
    }
    assert.equal(readFileSync(hostFile(root), 'utf8'), before);
  });
});
