#!/usr/bin/env node
// Delivery preparation for the exact real-server acceptance target; not application onboarding.
// DYNAMICX_JAVA_PROVISION=1; DYNAMICX_JAVA_PROVISION_JAVA and _INSTALLER are required.
// _OUTPUT defaults to target/java-acceptance-20261213/provision. Only its owned marker permits reuse.
// The original installer is never rewritten. Every staged artifact retains its original SHA-1/size.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const marker = '.dynamicx-java-provision-owned.json';
const expectedInstaller = '6e9da1f350ab34b303ebdec2d446389bd176632d84b61f7ba52eb5a80086c8ff';
const hash = (bytes, algorithm = 'sha256') => createHash(algorithm).update(bytes).digest('hex');
const encode = value => JSON.stringify(value, null, 2) + '\n';

function child(root, path) {
  assert(typeof path === 'string' && path && !path.includes('\\') && !path.includes(':') && !path.includes('\0'));
  const output = resolve(root, path), delta = relative(root, output);
  assert(delta && delta !== '..' && !delta.startsWith('..' + sep) && !isAbsolute(delta), 'artifact path escapes staging root');
  return output;
}

async function download(spec, destination, urls) {
  assert(/^[0-9a-f]{40}$/.test(spec.sha1) && Number.isSafeInteger(spec.size) && spec.size > 0, 'original artifact checksum and size are mandatory');
  try {
    const info = await lstat(destination);
    assert(info.isFile() && !info.isSymbolicLink(), 'cached artifact is not a regular file');
    const previous = await readFile(destination);
    assert.equal(previous.length, spec.size, `cached size mismatch: ${spec.path ?? destination}`);
    assert.equal(hash(previous, 'sha1'), spec.sha1, `cached checksum mismatch: ${spec.path ?? destination}`);
    return { path: spec.path ?? destination, bytes: spec.size, sha1: spec.sha1, sha256: hash(previous), reused: true };
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const failures = [];
  for (const url of [...new Set(urls)]) {
    // Fixed public endpoints only: no environment proxy credentials enter evidence.
    const parsed = new URL(url);
    assert(parsed.protocol === 'https:' && !parsed.username && !parsed.password, 'only public HTTPS artifact URLs are allowed');
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(45000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(bytes.length, spec.size, 'downloaded artifact size');
      assert.equal(hash(bytes, 'sha1'), spec.sha1, 'downloaded artifact original SHA-1');
      await mkdir(dirname(destination), { recursive: true });
      const part = `${destination}.acceptance-part`;
      await writeFile(part, bytes, { flag: 'wx' });
      await rename(part, destination);
      return { path: spec.path ?? destination, bytes: bytes.length, sha1: spec.sha1, sha256: hash(bytes), url };
    } catch (error) { failures.push({ url, message: error.cause?.code ?? error.message }); }
  }
  throw new Error(`Cannot stage verified artifact ${spec.path ?? destination}: ${JSON.stringify(failures)}`);
}

export async function provisionJavaAcceptance() {
  assert.equal(process.env.DYNAMICX_JAVA_PROVISION, '1', 'Official installation requires explicit DYNAMICX_JAVA_PROVISION=1');
  const java = await realpath(process.env.DYNAMICX_JAVA_PROVISION_JAVA);
  const installer = await realpath(process.env.DYNAMICX_JAVA_PROVISION_INSTALLER);
  const installerBytes = await readFile(installer);
  assert.equal(installerBytes.length, 6992416); assert.equal(hash(installerBytes), expectedInstaller);
  const { unzipSync } = await import('fflate');
  const archive = unzipSync(installerBytes);
  const profile = JSON.parse(Buffer.from(archive['install_profile.json']).toString('utf8'));
  const version = JSON.parse(Buffer.from(archive['version.json']).toString('utf8'));
  assert.equal(profile.minecraft, '1.21.1'); assert.match(profile.version, /21\.1\.268/);
  const output = resolve(process.env.DYNAMICX_JAVA_PROVISION_OUTPUT ?? join(root, 'target/java-acceptance-20261213/provision'));
  await mkdir(output, { recursive: true });
  try {
    const owner = JSON.parse(await readFile(join(output, marker), 'utf8'));
    assert.equal(owner.purpose, 'official-neoforge-21.1.268-acceptance'); assert.equal(owner.installerSha256, expectedInstaller);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const { readdir } = await import('node:fs/promises');
    assert.deepEqual(await readdir(output), [], 'never provision over an unowned directory');
    await writeFile(join(output, marker), encode({ purpose: 'official-neoforge-21.1.268-acceptance', installerSha256: expectedInstaller }), { flag: 'wx' });
  }
  const source = join(output, 'source'); await mkdir(source, { recursive: true });
  const metadataUrl = 'https://piston-meta.mojang.com/v1/packages/c3450e3aea95635510c29b470bb2b720023876e5/1.21.1.json';
  const metadataBytes = Buffer.from(await (await fetch(metadataUrl, { signal: AbortSignal.timeout(20000) })).arrayBuffer());
  assert.equal(hash(metadataBytes, 'sha1'), 'c3450e3aea95635510c29b470bb2b720023876e5');
  const metadata = JSON.parse(metadataBytes);
  await writeFile(join(source, '1.21.1.json'), metadataBytes);
  const records = [];
  const artifacts = new Map([...profile.libraries, ...version.libraries].map(library => [library.downloads.artifact.path, library.downloads.artifact]));
  const queue = [...artifacts.values()];
  let index = 0;
  await Promise.all(Array.from({ length: 5 }, async () => {
    while (index < queue.length) {
      const artifact = queue[index++];
      const mirror = `https://bmclapi2.bangbang93.com/maven/${artifact.path}`;
      const urls = new URL(artifact.url).hostname === 'maven.neoforged.net' ? [mirror] : [artifact.url, mirror];
      records.push(await download(artifact, child(source, `libraries/${artifact.path}`), urls));
      console.log(`Verified installer dependency ${records.length}/${queue.length}: ${artifact.path}`);
    }
  }));
  records.push(await download(metadata.downloads.server, child(source, 'libraries/net/minecraft/server/1.21.1/server-1.21.1.jar'), [metadata.downloads.server.url]));
  records.push(await download(metadata.downloads.server_mappings,
    child(source, 'libraries/net/minecraft/server/1.21.1-20240808.144430/server-1.21.1-20240808.144430-mappings.txt'), [metadata.downloads.server_mappings.url]));
  await writeFile(join(output, 'staged-artifacts.json'), encode({ installerSha256: expectedInstaller, officialMetadataUrl: metadataUrl, artifacts: records }));
  const ownedInstaller = join(output, 'neoforge-21.1.268-installer.jar');
  try { await copyFile(installer, ownedInstaller, 1); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  assert.equal(hash(await readFile(ownedInstaller)), expectedInstaller);
  const log = [];
  const exit = await new Promise((ok, bad) => {
    const child = spawn(java, ['-jar', ownedInstaller, '--offline', '--installServer', source], { cwd: source, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    child.once('error', bad);
    let timer = setTimeout(() => { child.kill(); bad(new Error('Owned official installer exceeded 5-minute preparation deadline')); }, 300000);
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
      const text = chunk.toString('utf8'); log.push(text); process.stdout.write(text);
    });
    child.once('close', (code, signal) => { clearTimeout(timer); ok({ code, signal, pid: child.pid }); });
  });
  await writeFile(join(output, 'installer-output.log'), log.join(''));
  await writeFile(join(output, 'installer-result.json'), encode(exit));
  assert.equal(exit.code, 0, 'Original official installer must finish successfully with integrity checks enabled');
  await lstat(join(source, 'libraries/net/neoforged/neoforge/21.1.268/win_args.txt'));
  // This is new acceptance metadata around the real installation, not a patched game/loader artifact.
  await writeFile(join(source, 'dynamicx-runtime.json'), encode({ schemaVersion: 1, installed: true, installationStatus: 'installed',
    launchReady: true, kind: 'java', gameVersion: '1.21.1', loader: 'neoforge', loaderVersion: '21.1.268',
    launch: { command: java, args: ['@user_jvm_args.txt', '@libraries/net/neoforged/neoforge/21.1.268/win_args.txt', 'nogui'], cwd: '.' },
    provenance: { source: 'original NeoForge installer with checksummed public mirror staging', installerSha256: expectedInstaller } }), { flag: 'wx' });
  console.log(JSON.stringify({ installed: true, realServerExecuted: false, source, installerSha256: expectedInstaller }));
  return { source, output };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.env.DYNAMICX_JAVA_PROVISION !== '1') console.log('SKIP official Java acceptance provisioning; set DYNAMICX_JAVA_PROVISION=1 and explicit JAVA/INSTALLER paths.');
  else await provisionJavaAcceptance();
}
