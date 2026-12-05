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
import { sealPayload, openPayload } from './protection/payload.mjs';
import { stripWasmCustomSections } from './protection/wasm.mjs';
import { obfuscate } from './protection/obfuscate.mjs';

const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
// Earlier SEA implementations ignore execArgvExtension, allowing preloads to run
// before the authenticated loader can reject them.
if (nodeMajor < 24 || (nodeMajor === 24 && nodeMinor < 7)) throw new Error('Protected builds require Node.js 24.7.0 or newer');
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
    let bytes = await readFile(file);
    if (name.endsWith('.js')) {
      if (/(?:\/\/[#@]|\/\*[#@])\s*sourceMappingURL/.test(bytes.toString('utf8'))) throw new Error(`Unexpected source map reference: ${name}`);
      // Three.js is already minified. Keep its render loop out of the additional
      // transformation; first-party UI and protocol code receive obfuscation.
      if (!/^web\/assets\/three-[^/]+\.js$/.test(name)) bytes = Buffer.from(obfuscate(bytes.toString('utf8'), 'browser-no-eval'));
    }
    files.set(name, bytes);
  }
}
await collect(web);
let resourceInfo;
if(flags.length){const bundle=await collectResourceBundle(resolve(flags[1]));files.set('resources/bundle.zip',bundle.bytes);resourceInfo=bundle.info;}
if (!files.has('web/index.html')) throw new Error('Build the WebUI before packaging');
const settings = { bundle: true, platform: 'node', mainFields: ['module', 'main'], target: 'node24', format: 'cjs', minify: true, legalComments: 'eof', write: false };
const application = await build({ ...settings, entryPoints: [join(root, 'apps/server/src/index.ts')], define: { 'import.meta.url': '"file:///dynamicx/embedded/index.js"' } });
files.set('app.cjs', Buffer.from(obfuscate(application.outputFiles[0].text)));
const sealed = sealPayload(files);
if (openPayload(sealed.payload, sealed).size !== files.size) throw new Error('Payload verification failed before injection');
const packed = join(work, 'dynamicx.payload'), bootstrap = join(work, 'bootstrap.cjs');
await writeFile(packed, sealed.payload);
const loader = await build({ ...settings, entryPoints: [join(root, 'scripts/protection/bootstrap.mjs')], define: {
  DYNAMICX_PAYLOAD_KEY: JSON.stringify(sealed.key.toString('base64')),
  DYNAMICX_PAYLOAD_PUBLIC_KEY: JSON.stringify(sealed.publicKey.toString('base64')),
  DYNAMICX_PAYLOAD_SHA256: JSON.stringify(sealed.sha256),
} });
await writeFile(bootstrap, obfuscate(loader.outputFiles[0].text));
const blob = join(work, 'dynamicx.blob'), config = join(work, 'sea.json');
// Node must ignore NODE_OPTIONS before loading any JavaScript; checking it inside
// the application is too late to prevent preload or inspector injection.
await writeFile(config, JSON.stringify({ main: bootstrap, output: blob, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false, execArgv: process.platform === 'win32' ? [] : ['--disable-sigusr1'], execArgvExtension: 'none', assets: { 'dynamicx.payload': packed } }, null, 2));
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
    protection: { format: 1, encryption: 'AES-256-GCM', signature: 'Ed25519', javascript: 'obfuscated', wasm: 'custom-sections-stripped', sourceMaps: false },
  };
  await writeFile(join(out, 'build-info.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(`Built ${executable} (${(bytes.length / 1024 / 1024).toFixed(1)} MiB); protected runtime, engine and WebUI embedded.`);
} finally {
  await rm(staged, { force: true });
}
