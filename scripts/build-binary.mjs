import { collectResourceBundle } from './resource-bundle.mjs';
import { build } from 'esbuild';
import { inject } from 'postject';
import { readFile, writeFile, copyFile, mkdir, readdir, chmod, rename, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { injectAndroidSea } from './inject-android-sea.mjs';
import { generateLegalNotices } from './legal-notices.mjs';
import { packPayload, openPayload, PAYLOAD_FORMAT } from './protection/payload.mjs';
import { stripWasmCustomSections } from './protection/wasm.mjs';
const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const flags=process.argv.slice(2);if(flags.length&&!(flags.length===2&&flags[0]==='--resource-config'))throw new Error('Usage: build-binary.mjs [--resource-config config.json]');
const out = join(root, 'dist'), work = join(root, 'target/sea'), web = join(root, 'apps/web/dist');
function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited ${result.status}`);
}
await mkdir(work, { recursive: true });
await mkdir(out, { recursive: true });
const legal = await generateLegalNotices(root, work);
const files = new Map([
  ['engine.wasm', stripWasmCustomSections(await readFile(join(resolve(root,process.env.CARGO_TARGET_DIR||'target'), 'wasm32-unknown-unknown/release/dynamicx_engine.wasm')))],
  ['legal/LICENSE', legal.license], ['legal/THIRD-PARTY-NOTICES.txt', legal.notices],
]);
async function collect(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) { await collect(file); continue; }
    if (!entry.isFile()) throw new Error(`Unexpected WebUI asset: ${file}`);
    const name = 'web/' + relative(web, file).split(sep).join('/');
    if (/\.map$/i.test(name)) throw new Error(`Source maps must not be packaged: ${name}`);
    const bytes = await readFile(file);
    if (name.endsWith('.js') && /(?:\/\/[#@]|\/\*[#@])\s*sourceMappingURL/.test(bytes.toString('utf8'))) throw new Error(`Unexpected source map reference: ${name}`);
    files.set(name, bytes);
  }
}
await collect(web);
let resourceInfo;
if(flags.length){const bundle=await collectResourceBundle(resolve(flags[1]));files.set('resources/bundle.zip',bundle.bytes);resourceInfo=bundle.info;}
if (!files.has('web/index.html')) throw new Error('Build the WebUI before packaging');
const settings = { bundle: true, platform: 'node', mainFields: ['module', 'main'], target: 'node24', format: 'cjs', minify: true, legalComments: 'eof', write: false };
const application = await build({ ...settings, entryPoints: [join(root, 'apps/server/src/index.ts')], define: { 'import.meta.url': '"file:///dynamicx/embedded/index.js"' } });
files.set('app.cjs', Buffer.from(application.outputFiles[0].text));
const archive = packPayload(files);
const verified = openPayload(archive.payload, archive);
for (const [name, bytes] of files) if (!verified.get(name)?.equals(bytes)) throw new Error(`Payload verification failed before injection: ${name}`);
const packed = join(work, 'dynamicx.payload'), bootstrap = join(work, 'bootstrap.cjs');
await writeFile(packed, archive.payload);
const loader = await build({ ...settings, entryPoints: [join(root, 'scripts/protection/bootstrap.mjs')], define: {
  DYNAMICX_PAYLOAD_SHA256: JSON.stringify(archive.sha256),
} });
await writeFile(bootstrap, loader.outputFiles[0].text);
const blob = join(work, 'dynamicx.blob'), config = join(work, 'sea.json');
await writeFile(config, JSON.stringify({ main: bootstrap, output: blob, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false, assets: { 'dynamicx.payload': packed } }, null, 2));
run(process.execPath, ['--experimental-sea-config', config]);
const filename = process.platform === 'win32' ? 'dynamicx.exe' : 'dynamicx';
const executable = join(out, filename), staged = join(out, `.building-${process.pid}-${filename}`);
try {
  // Renaming a completed file keeps a running Unix instance and the previous
  // working binary intact if injection or startup verification fails.
  await copyFile(process.execPath, staged);
  await chmod(staged, 0o755);
  if (process.platform === 'darwin') run('codesign', ['--remove-signature', staged]);
  if (process.platform === 'android') await injectAndroidSea(staged, await readFile(blob));
  else await inject(staged, 'NODE_SEA_BLOB', await readFile(blob), { sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2', ...(process.platform === 'darwin' ? { machoSegmentName: 'NODE_SEA' } : {}) });
  if (process.platform === 'darwin') run('codesign', ['--sign', '-', staged]);
  run(staged, ['--version']);
  const bytes = await readFile(staged), sum = createHash('sha256').update(bytes).digest('hex');
  await rename(staged, executable);
  await writeFile(executable + '.sha256', `${sum}  ${filename}\n`);
  await writeFile(join(out, 'LICENSE'), legal.license);
  await writeFile(join(out, 'THIRD-PARTY-NOTICES.txt'), legal.notices);
  const manifest = {
    name: 'DynamicX', version: JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version,
    platform: process.platform, arch: process.arch, node: process.version, bytes: bytes.length, sha256: sum,
    engine: 'Rust WebAssembly', embeddedAssets: files.size, resources: resourceInfo || null,
    packaging: { format: PAYLOAD_FORMAT, compression: 'Brotli', integrity: 'SHA-256', encryption: false, signature: false, javascript: 'minified', wasm: 'custom-sections-stripped', sourceMaps: false },
  };
  await writeFile(join(out, 'build-info.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(`Built ${executable} (${(bytes.length / 1024 / 1024).toFixed(1)} MiB); Brotli-compressed runtime, engine, WebUI and legal notices embedded with SHA-256 integrity checks.`);
} finally {
  await rm(staged, { force: true });
}
