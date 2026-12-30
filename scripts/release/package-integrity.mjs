import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, existsSync, mkdtempSync, realpathSync, symlinkSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

// npm supplies the target package even when prepack starts without dist.
export const lifecyclePackageRoot = () => path.dirname(process.env.npm_package_json);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function tree(root, relative, result) {
  for (const entry of readdirSync(path.join(root, relative), { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name))) {
    const file = path.posix.join(relative, entry.name);
    if (entry.isDirectory()) tree(root, file, result);
    else if (entry.isFile()) result[file] = hash(readFileSync(path.join(root, file)));
    else throw Error(`integrity: nonregular input ${file}`);
  }
}
function packageDataDirs(root) {
  // Prepack also runs without dist. Read the source constants so a missing
  // package.json files entry cannot remove its own required-asset check.
  const source = readFileSync(path.join(root, 'src/hub/builtin-machine.ts'), 'utf8');
  const location = name => {
    const match = source.match(new RegExp(`export const ${name} = '([^']+)';`));
    if (!match) throw Error(`integrity: cannot read package location ${name}`);
    return match[1];
  };
  return [location('BUILTIN_MACHINE_DIR').split('/')[0] + '/', location('HOST_SKILL_DIR') + '/'];
}
export function inputs(root) {
  const result = {};
  for (const dir of ['src', ...packageDataDirs(root), 'scripts']) tree(root, dir, result);
  for (const file of ['package.json', 'package-lock.json', 'tsconfig.json']) result[file] = hash(readFileSync(path.join(root, file)));
  return result;
}
export function toolchain(root) {
  const compiler = {};
  tree(root, 'node_modules/typescript/lib', compiler);
  tree(root, 'node_modules/@types/node', compiler);
  return { node: process.version, node_sha256: hash(readFileSync(process.execPath)),
    typescript: JSON.parse(readFileSync(path.join(root, 'node_modules/typescript/package.json'))).version,
    compiler_sha256: hash(JSON.stringify(compiler)) };
}
export function outputs(root) {
  const result = {};
  tree(root, 'dist', result);
  delete result['dist/build-integrity.json'];
  return result;
}
const equal = (a,b) => JSON.stringify(a) === JSON.stringify(b);
export function verifyBuild(root) {
  const manifest = JSON.parse(readFileSync(path.join(root, 'dist/build-integrity.json'), 'utf8'));
  if (manifest.schema !== 1 || !equal(manifest.inputs, inputs(root)) || !equal(manifest.toolchain, toolchain(root)) || !equal(manifest.outputs, outputs(root))) {
    throw Error('integrity: source/toolchain/dist content differs from the clean build');
  }
  return manifest;
}
export function smokeTar(root, tar) {
  const expected = verifyBuild(root), temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tut-package-smoke-')));
  try {
    execFileSync('tar', ['-xzf', tar, '-C', temp], { stdio: 'pipe' });
    const unpacked = path.join(temp, 'package');
    const actual = JSON.parse(readFileSync(path.join(unpacked, 'dist/build-integrity.json'), 'utf8'));
    if (!equal(actual, expected) || !equal(outputs(unpacked), expected.outputs)) throw Error('integrity: tar dist differs from the clean build');
    const packagedDirs = packageDataDirs(root);
    for (const [file, digest] of Object.entries(expected.inputs)) {
      if ((file === 'package.json' || file.startsWith('scripts/usage-audit/') || packagedDirs.some(dir => file.startsWith(dir))) && (!existsSync(path.join(unpacked, file)) || hash(readFileSync(path.join(unpacked, file))) !== digest)) {
        throw Error(`integrity: tar runtime input differs: ${file}`);
      }
    }
    symlinkSync(path.join(root, 'node_modules'), path.join(unpacked, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    // Static imports link the entire watcher graph before its CLI branch runs.
    const help = execFileSync(process.execPath, [path.join(unpacked, 'scripts/usage-audit/run.mjs'), '--help'], { encoding: 'utf8', timeout: 15_000 });
    if (!help.includes('usage-audit --watch | --since ISO8601 | --backfill | --recover') || !help.includes('--root PROJECT_ROOT')) throw Error('integrity: watcher --help did not actually render');
    return hash(readFileSync(tar));
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
