import { roleSkillPath } from '../../../src/hub/role-catalog.js';
import { BUILTIN_MACHINE_DIR, HOST_SKILL_DIR, MACHINE_FILES, packageRoot } from '../../../src/hub/builtin-machine.js';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const execFileAsync = promisify(execFile);
const GATE_SCRIPT = path.join(packageRoot, 'scripts/release/assert-release.js');

/**
 * The gate resolves the package root from its own location, so each case gets
 * a fresh fake root: the gate script is copied into <root>/scripts/release/ and the
 * dist/skills files under test are materialized around it.
 */
async function makeRoot(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "tut-assert-release-"));
  await mkdir(path.join(root, "scripts", "release"), { recursive: true });
  await copyFile(GATE_SCRIPT, path.join(root, "scripts", "release", "assert-release.js"));
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return root;
}

/** Complete, healthy fixture — individual cases delete/shrink one entry. */
const skillFile = (role: string) => path.relative(packageRoot, roleSkillPath(role, false)).split(path.sep).join('/');
const HEALTHY_FILES: Record<string, string> = {
  ...Object.fromEntries(['hub/builtin-machine.js', 'hub/role-catalog.js', 'protocol/roles.js'].map(file => [`dist/${file}`, readFileSync(new URL(`../../../dist/${file}`, import.meta.url), 'utf8')])),
  ...Object.fromEntries(Object.values(MACHINE_FILES).map(file => [path.posix.join(BUILTIN_MACHINE_DIR, file), readFileSync(path.join(packageRoot, BUILTIN_MACHINE_DIR, file), 'utf8')])),
  "scripts/windows-run/broker.ps1": "# broker\n",
  "scripts/windows-run/native.cs": "// native helper\n",
  ...Object.fromEntries(['basic.js','public/usage.js','public/probe.js','public/diagnostics.js','public/index.js','public/transition.js','public/configuration.js','public/declarations.js','public/native-compat.js','profiles/catalog.json','binding.schema.json','profile.schema.json',...['codex','pi','opencode'].map(id=>`native/${id}/profile.json`)].map(file=>[`dist/agents/${file}`,'export {};\n'])),
  'dist/app/agents.js':'export {};\n',
  [path.posix.join(HOST_SKILL_DIR, 'agent-onboarding.md')]:'declaration authoring instructions\n',
  "dist/core/cli.js": `export {};\n${"x".repeat(201)}`,
  "dist/app/cli.js": `export {};\n${"x".repeat(2_001)}`,
  "dist/cli.js": `#!/usr/bin/env node\n${"x".repeat(10_001)}`,
  "dist/herdr/launcher/pane-runner.js": "export {};\n",
  [skillFile('architect')]: "# architect\n",
  [skillFile('executor')]: "# executor\n",
  [skillFile('reviewer')]: "# reviewer\n",
  [skillFile('host')]: "# host\n",
};

async function runGate(root: string): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [path.join(root, "scripts", "release", "assert-release.js")], {
      cwd: root,
    });
    return { code: 0, stdout, stderr };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    return { code: err.code ?? -1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

const roots: string[] = [];
function freshRoot(files: Record<string, string>): Promise<string> {
  return makeRoot(files).then((root) => {
    roots.push(root);
    return root;
  });
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("scripts/release/assert-release.js release gate", () => {
  it.each([MACHINE_FILES.workflow,MACHINE_FILES.legacy])('requires packaged workflow asset %s', async name => {
    const files={...HEALTHY_FILES};delete files[path.posix.join(BUILTIN_MACHINE_DIR, name)];
    const result=await runGate(await freshRoot(files));
    expect(result.code).toBe(1);expect(result.stderr).toContain(name);
  });
  it.each(['broker.ps1', 'native.cs'])('requires the installed Windows helper %s', async name => {
    const files = { ...HEALTHY_FILES };
    delete files[`scripts/windows-run/${name}`];
    const result = await runGate(await freshRoot(files));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(name);
  });
  it("requires the basic compiler runtime module", async()=>{
    const files={...HEALTHY_FILES};delete files['dist/agents/basic.js'];
    const result=await runGate(await freshRoot(files));
    expect(result.code).toBe(1);expect(result.stderr).toContain(path.join('dist','agents','basic.js'));
  });
  it('requires the packaged role data with a precise path', async () => {
    const files = { ...HEALTHY_FILES };
    delete files[path.posix.join(BUILTIN_MACHINE_DIR, MACHINE_FILES.roles)];
    const result = await runGate(await freshRoot(files));
    expect(result.code).toBe(1);
    expect(result.stderr.replace(/\\+/g,'/')).toContain(path.posix.join(BUILTIN_MACHINE_DIR, MACHINE_FILES.roles));
  });
  it("passes when every runtime entry exists and is non-empty", async () => {
    const root = await freshRoot(HEALTHY_FILES);
    const result = await runGate(root);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("assert-release: ok");
  });

  it("fails when dist/cli.js is missing (the 0.5.0 incident shape)", async () => {
    const files = { ...HEALTHY_FILES };
    delete files["dist/cli.js"];
    const root = await freshRoot(files);
    const result = await runGate(root);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(path.join("dist", "cli.js"));
  });

  it.each(["core", "app"].flatMap(dir => ["", "truncated"].map(content => [dir, content])))("rejects a missing/undersized %s CLI entry (%s)", async (dir, content) => {
    const files = { ...HEALTHY_FILES };
    if (content) files[`dist/${dir}/cli.js`] = content;
    else delete files[`dist/${dir}/cli.js`];
    const result = await runGate(await freshRoot(files));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(path.join('dist', dir!, 'cli.js'));
  });

  it("fails when dist/herdr/launcher/pane-runner.js is missing (absolute-path pane contract)", async () => {
    const files = { ...HEALTHY_FILES };
    delete files["dist/herdr/launcher/pane-runner.js"];
    const root = await freshRoot(files);
    const result = await runGate(root);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("pane-runner.js");
  });

  // Deletion regression: every emitted artifact must be rejected in dirty dist.
  it.each(["probe-runner", "probe-channel"].flatMap(name =>
    ["js", "d.ts", "map", "js.map", "d.ts.map"].map(ext => `${name}.${ext}`)))
  ("rejects retired artifact %s", async name => {
    const root = await freshRoot({ ...HEALTHY_FILES, [`dist/launcher/${name}`]: "stale" });
    const result = await runGate(root);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`retired artifact dist/launcher/${name}`);
  });

  it('rejects a retired probe in the new herdr zone too', async () => {
    const root = await freshRoot({ ...HEALTHY_FILES, 'dist/herdr/launcher/probe-runner.js': 'stale' });
    const result = await runGate(root);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('retired artifact dist/herdr/launcher/probe-runner.js');
  });

  it("fails when a skills role file is missing (kickoff prompt contract)", async () => {
    const files = { ...HEALTHY_FILES };
    delete files[skillFile('executor')];
    const root = await freshRoot(files);
    const result = await runGate(root);
    expect(result.code).toBe(1);
    expect(result.stderr.replace(/\\+/g,'/')).toContain(skillFile('executor'));
  });

  it("fails when a runner exists but is empty (non-empty assertion)", async () => {
    const root = await freshRoot({ ...HEALTHY_FILES, "dist/herdr/launcher/pane-runner.js": "" });
    const result = await runGate(root);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("pane-runner.js");
    expect(result.stderr).toContain("suspiciously small");
  });

  it("fails when a runner path is a directory (its nonzero size would pass a bare non-empty check)", async () => {
    const root = await freshRoot(HEALTHY_FILES);
    const runner = path.join(root, "dist", "herdr", "launcher", "pane-runner.js");
    await rm(runner);
    await mkdir(runner);
    await writeFile(path.join(runner, "placeholder.js"), "export {};\n"); // non-empty directory content
    const result = await runGate(root);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("pane-runner.js");
    expect(result.stderr).toContain("not a regular file");
  });

  it("accepts a symlink pointing at a regular file (statSync follows links)", async () => {
    const root = await freshRoot(HEALTHY_FILES);
    const launcher = path.join(root, "dist", "herdr", "launcher");
    await copyFile(path.join(launcher, "pane-runner.js"), path.join(launcher, "pane-runner.real.js"));
    await rm(path.join(launcher, "pane-runner.js"));
    await symlink(path.join(launcher, "pane-runner.real.js"), path.join(launcher, "pane-runner.js"));
    const result = await runGate(root);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("assert-release: ok");
  });

  it("fails when dist/cli.js is present but undersized (the original 10KB heuristic)", async () => {
    const root = await freshRoot({ ...HEALTHY_FILES, "dist/cli.js": "#!/usr/bin/env node\nsmall" });
    const result = await runGate(root);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(path.join("dist", "cli.js"));
    expect(result.stderr).toContain("suspiciously small");
  });

  it("names every missing entry in one run instead of stopping at the first", async () => {
    const files = { ...HEALTHY_FILES };
    delete files["dist/herdr/launcher/pane-runner.js"];
    delete files[skillFile('host')];
    const root = await freshRoot(files);
    const result = await runGate(root);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("pane-runner.js");
    expect(result.stderr.replace(/\\+/g,'/')).toContain(skillFile('host'));
  });
});


it('uses workflow worker definitions and preserves runtime metadata through the unified role entry', async () => {
  const declaration = JSON.parse(HEALTHY_FILES[path.posix.join(BUILTIN_MACHINE_DIR, MACHINE_FILES.workflow)]!);
  const metadata = JSON.parse(HEALTHY_FILES[path.posix.join(BUILTIN_MACHINE_DIR, MACHINE_FILES.roles)]!);
  for (const role of declaration.roles) {
    const runtime = metadata.roles[role.id];
    for (const key of ['id', 'name', 'label', 'default_route']) expect(runtime).not.toHaveProperty(key);
    expect(runtime.skill).not.toHaveProperty('path');
  }
  const worker = declaration.roles.find((role: {id: string}) => role.id === 'executor');
  worker.name = 'Declared executor';
  worker.skill = './declared-executor.md';
  worker.default_route = 'declared-route';
  // Metadata keys and order arrays refer to the identity declared by workflow.
  worker.id = 'declared-executor';
  metadata.roles[worker.id] = metadata.roles.executor;
  delete metadata.roles.executor;
  for (const key of ['skill_order', 'probe_order']) metadata[key] = metadata[key].map((id: string) => id === 'executor' ? worker.id : id);
  const root = await freshRoot({ ...HEALTHY_FILES,
    [path.posix.join(BUILTIN_MACHINE_DIR, MACHINE_FILES.roles)]: JSON.stringify(metadata),
    [path.posix.join(BUILTIN_MACHINE_DIR, MACHINE_FILES.workflow)]: JSON.stringify(declaration) });
  const loader = pathToFileURL(path.join(root, 'dist/hub/role-catalog.js')).href;
  const result = await execFileAsync(process.execPath, ['--input-type=module', '-e',
    `const m=await import(${JSON.stringify(loader)}); console.log(JSON.stringify({roles:m.WORKER_ROLES,worker:m.getRole('declared-executor'),host:m.getRole('host'),skill:m.roleSkillPath('declared-executor',false),form:m.formRole('implementation-initial').id,continuity:m.continuityRoles('detached'),frozen:Object.isFrozen(m.ROLE_DATA.roles)&&Object.isFrozen(m.getRole('declared-executor').skill)}));`]);
  expect(JSON.parse(result.stdout)).toEqual({
    roles: declaration.roles.map((role: {id: string}) => role.id),
    worker: { ...metadata.roles[worker.id], id: worker.id, label: worker.name, default_route: worker.default_route,
      skill: { ...metadata.roles[worker.id].skill, path: `${BUILTIN_MACHINE_DIR}/declared-executor.md` } },
    host: { ...metadata.roles.host, id: 'host' },
    skill: path.join(await realpath(root), BUILTIN_MACHINE_DIR, 'declared-executor.md'),
    form: worker.id, continuity: [worker.id, 'reviewer'], frozen: true,
  });
});

it.each(['missing', 'orphan', 'coordinator', 'order'] as const)('rejects %s runtime role references', async variant => {
  const metadata = JSON.parse(HEALTHY_FILES[path.posix.join(BUILTIN_MACHINE_DIR, MACHINE_FILES.roles)]!);
  if (variant === 'missing') delete metadata.roles.executor;
  if (variant === 'orphan') metadata.roles.orphan = metadata.roles.executor;
  if (variant === 'coordinator') metadata.roles.executor = metadata.roles.host;
  if (variant === 'order') metadata.probe_order.push('absent');
  const root = await freshRoot({ ...HEALTHY_FILES,
    [path.posix.join(BUILTIN_MACHINE_DIR, MACHINE_FILES.roles)]: JSON.stringify(metadata) });
  const loader = pathToFileURL(path.join(root, 'dist/hub/role-catalog.js')).href;
  await expect(execFileAsync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(loader)})`]))
    .rejects.toThrow(path.join(root, BUILTIN_MACHINE_DIR, MACHINE_FILES.roles));
});

it.each([
  ['skill_order', 'architect'],
  ['probe_order', 'executor'],
] as const)('rejects a non-string %s element in both the loader and release gate', async (field, id) => {
  const asset = path.posix.join(BUILTIN_MACHINE_DIR, MACHINE_FILES.roles);
  const metadata = JSON.parse(HEALTHY_FILES[asset]!);
  metadata[field] = metadata[field].map((role: string) => role === id ? [role] : role);
  const root = await freshRoot({ ...HEALTHY_FILES, [asset]: JSON.stringify(metadata) });
  const loader = pathToFileURL(path.join(root, 'dist/hub/role-catalog.js')).href;
  const loaded = await execFileAsync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(loader)})`])
    .then(({ stderr }) => ({ code: 0, stderr }), (error: { code: number; stderr: string }) => error);
  for (const result of [loaded, await runGate(root)]) {
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(path.join(root, BUILTIN_MACHINE_DIR, MACHINE_FILES.roles));
    expect(result.stderr).toContain('invalid role data');
  }
});

it('prepack replaces stale dist, fingerprints content, and smokes the final tar including its actual help', async () => {
  const repository=packageRoot;
  const root=await realpath(await mkdtemp(path.join(tmpdir(),'tut-pack-integrity-')));roots.push(root);
  for(const dir of ['src',BUILTIN_MACHINE_DIR.split('/')[0]!,HOST_SKILL_DIR,'scripts'])await cp(path.join(repository,dir),path.join(root,dir),{recursive:true});
  for(const file of ['package.json','package-lock.json','tsconfig.json','README.md','LICENSE'])await copyFile(path.join(repository,file),path.join(root,file));
  await symlink(await realpath(path.join(repository,'node_modules')),path.join(root,'node_modules'),process.platform==='win32'?'junction':'dir');
  await mkdir(path.join(root,'dist/agents/public'),{recursive:true});
  await writeFile(path.join(root,'dist/agents/public/usage.js'),'export {}; // old dist without readUsage');
  await writeFile(path.join(root,'dist/retired.js'),'stale build residue');
  const cache=path.join(root,'npm-cache'),destination=path.join(root,'packed');await mkdir(destination);
  const env={...process.env,npm_config_cache:cache,npm_config_update_notifier:'false'};
  const npmCommand=process.env.npm_execpath?process.execPath:'npm';
  const npmArgs=process.env.npm_execpath?[process.env.npm_execpath]:[];
  const packed=await execFileAsync(npmCommand,[...npmArgs,'pack','--foreground-scripts','--pack-destination',destination],{cwd:root,env,maxBuffer:8*1024*1024});
  expect(packed.stdout+packed.stderr).toContain('postpack: final tar watcher --help verified');
  await expect(stat(path.join(root,'dist/retired.js'))).rejects.toThrow();
  const manifest=JSON.parse(await readFile(path.join(root,'dist/build-integrity.json'),'utf8'));
  expect(manifest.toolchain.node_sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(manifest.inputs['src/agents/usage.ts']).toMatch(/^[a-f0-9]{64}$/);
  for (const name of ['agent-onboarding.md', 'host.md']) {
    expect(manifest.inputs[path.posix.join(HOST_SKILL_DIR, name)]).toMatch(/^[a-f0-9]{64}$/);
  }
  const pkg=JSON.parse(await readFile(path.join(root,'package.json'),'utf8'));
  const tar=path.join(destination,`${pkg.name}-${pkg.version}.tgz`);
  const { stdout: members } = await execFileAsync('tar', ['-tzf', tar]);
  for (const name of Object.values(MACHINE_FILES)) {
    expect(members.split(/\r?\n/)).toContain(`package/${BUILTIN_MACHINE_DIR}/${name}`);
  }
  expect(members).not.toContain('package/dist/scenarios/');
  expect(members.split(/\r?\n/)).not.toContain(`package/${BUILTIN_MACHINE_DIR}/common.md`);
  expect(members).not.toContain('package/dist/worker-skills/');
  const unpacked = path.join(root, 'installed');
  await mkdir(unpacked);
  await execFileAsync('tar', ['-xzf', tar, '-C', unpacked]);
  const installed = path.join(unpacked, 'package');
  await symlink(await realpath(path.join(repository, 'node_modules')), path.join(installed, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const role of ['architect', 'executor', 'reviewer']) {
    const source = await readFile(roleSkillPath(role));
    expect((await readFile(path.join(installed, skillFile(role)))).equals(source)).toBe(true);
    const { stdout, stderr } = await execFileAsync(process.execPath, [path.join(installed, 'dist/cli.js'), 'skill', role], { cwd: unpacked, encoding: 'buffer' });
    expect(stdout.equals(source)).toBe(true);
    expect(stderr.length).toBe(0);
    // All three launcher entry points resolve this same installed asset path.
    for (const entry of ['dist/standalone/launcher-detached/plan.js', 'dist/herdr/notifier/tui-lane.js', 'dist/herdr/launcher/start-next.js']) {
      const workflow = new URL(path.posix.join(BUILTIN_MACHINE_DIR, MACHINE_FILES.workflow), new URL('../../../', pathToFileURL(path.join(installed, entry))));
      const declaration = JSON.parse(await readFile(workflow, 'utf8'));
      const skill = new URL(declaration.roles.find((item: {id: string}) => item.id === role).skill, workflow);
      expect((await readFile(skill)).equals(source)).toBe(true);
    }
  }
  const roleAsset = path.join(BUILTIN_MACHINE_DIR, MACHINE_FILES.roles);
  const snapshotLoader = pathToFileURL(path.join(installed, 'dist/hub/workflow-snapshot.js')).href;
  const { stdout: loaded } = await execFileAsync(process.execPath, ['--input-type=module', '-e', `
    const { loadWorkflowSnapshot } = await import(${JSON.stringify(snapshotLoader)});
    const snapshots = await Promise.all([false, true].map(legacy => loadWorkflowSnapshot(${JSON.stringify(path.join(unpacked, '.context-hub'))}, undefined, 'full', legacy)));
    console.log(JSON.stringify(snapshots.map(({ source, roles }) => ({ source, roles: roles.map(({ id, skill_body }) => ({ id, skill_body })) }))));
  `], { cwd: unpacked });
  const snapshots = JSON.parse(loaded) as { source: string; roles: { id: string; skill_body: string }[] }[];
  expect(snapshots.map(snapshot => path.basename(snapshot.source))).toEqual([MACHINE_FILES.workflow, MACHINE_FILES.legacy]);
  for (const snapshot of snapshots) {
    expect(path.dirname(snapshot.source)).toBe(path.join(installed, BUILTIN_MACHINE_DIR));
    for (const role of snapshot.roles) {
      expect(role.skill_body).toBe(await readFile(roleSkillPath(role.id), 'utf8'));
    }
  }
  for (const name of [MACHINE_FILES.workflow,MACHINE_FILES.legacy]) {
    const asset=path.join(BUILTIN_MACHINE_DIR,name);
    const source=await readFile(path.join(repository,asset));
    expect((await readFile(path.join(root,asset))).equals(source)).toBe(true);
    expect((await readFile(path.join(installed,asset))).equals(source)).toBe(true);
    const value=JSON.parse(source.toString('utf8'));
    const declaration=name===MACHINE_FILES.workflow?value:value.declaration;
    for (const role of declaration.roles) {
      const skill=path.resolve(path.dirname(path.join(installed,asset)),role.skill);
      expect((await readFile(skill)).equals(await readFile(roleSkillPath(role.id)))).toBe(true);
    }
  }
  const roleSource = await readFile(path.join(repository, roleAsset));
  expect((await readFile(path.join(root, roleAsset))).equals(roleSource)).toBe(true);
  const installedRoles = path.join(installed, roleAsset);
  expect((await readFile(installedRoles)).equals(roleSource)).toBe(true);
  const roleLoader = pathToFileURL(path.join(installed, 'dist/hub/role-catalog.js')).href;
  const loadRoles = () => execFileAsync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(roleLoader)})`], { cwd: unpacked });
  await loadRoles();
  await writeFile(installedRoles, '{broken');
  await expect(loadRoles()).rejects.toThrow(installedRoles);
  await rm(installedRoles);
  await expect(loadRoles()).rejects.toThrow(installedRoles);
  await writeFile(installedRoles, roleSource);
  const checker=path.join(root,'scripts/release/package-integrity.mjs');
  const runCheck=()=>execFileAsync(process.execPath,['--input-type=module','-e',`const m=await import(${JSON.stringify(pathToFileURL(checker).href)});m.smokeTar(${JSON.stringify(root)},${JSON.stringify(tar)});`],{cwd:root,env});
  await runCheck();
  const source=path.join(root,'src/agents/usage.ts'),before=await readFile(source,'utf8'),stamp=await stat(source);
  await writeFile(source,before.replace('export function sessionUsage','export function missingUsage'));await utimes(source,stamp.atime,stamp.mtime);
  await expect(runCheck()).rejects.toThrow();await writeFile(source,before);
  const scenario = path.join(root, BUILTIN_MACHINE_DIR, MACHINE_FILES.workflow);
  const scenarioBefore = await readFile(scenario);
  await writeFile(scenario, '{}');
  await expect(runCheck()).rejects.toThrow();
  await writeFile(scenario, scenarioBefore);
  // Even a self-consistent output manifest cannot hide a broken ESM link or
  // an entry that exits zero without rendering --help.
  const usage=path.join(root,'dist/agents/public/usage.js'),original=await readFile(usage,'utf8');
  const moduleUrl=new URL('../../../scripts/release/package-integrity.mjs',import.meta.url).href;
  const integrity=await import(moduleUrl);
  for(const [file,content] of [[usage,original.replace('export async function readUsage','async function readUsage')],[path.join(root,'scripts/usage-audit/run.mjs'),'export {};\n']] as [string,string][]) {
    const saved=await readFile(file,'utf8');await writeFile(file,content!);
    manifest.inputs=integrity.inputs(root);manifest.outputs=integrity.outputs(root);
    await writeFile(path.join(root,'dist/build-integrity.json'),JSON.stringify(manifest));
    await execFileAsync(npmCommand,[...npmArgs,'pack','--ignore-scripts','--pack-destination',destination],{cwd:root,env,maxBuffer:8*1024*1024});
    await expect(runCheck()).rejects.toThrow();await writeFile(file,saved);
  }
  // Required Host assets stay independent of the package list under test.
  await writeFile(path.join(root, 'package.json'), JSON.stringify({
    ...pkg, files: pkg.files.filter((entry: string) => entry !== `${HOST_SKILL_DIR}/`),
  }));
  await expect(execFileAsync(npmCommand, [...npmArgs, 'pack', '--foreground-scripts', '--pack-destination', destination], {
    cwd: root, env, maxBuffer: 8 * 1024 * 1024,
  })).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining(`integrity: tar runtime input differs: ${HOST_SKILL_DIR}/agent-onboarding.md`),
  });
},120_000);
