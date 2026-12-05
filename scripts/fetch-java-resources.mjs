#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile, rename, rm, stat } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import yauzl from 'yauzl';

const args = process.argv.slice(2), versions = args.filter(a => !a.startsWith('--'));
if (args.some(a => a.startsWith('--') && a !== '--reports') || versions.some(v => !['1.20.1', '1.21.1'].includes(v))) throw new Error('Usage: node scripts/fetch-java-resources.mjs [1.20.1] [1.21.1] [--reports]');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'MinecraftJava-Resources');
await mkdir(root, { recursive: true });
async function json(url) { const r = await fetch(url, { signal: AbortSignal.timeout(60000) }); if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`); return r.json(); }
async function download(info, file) {
  if (!/^https:\/\/piston-data\.mojang\.com\//.test(info.url) || !/^[a-f0-9]{40}$/.test(info.sha1)) throw new Error('Unexpected Mojang download metadata');
  const valid = async () => (await stat(file).catch(() => null))?.size === info.size && createHash('sha1').update(await readFile(file)).digest('hex') === info.sha1;
  if (await valid()) return;
  const response = await fetch(info.url, { signal: AbortSignal.timeout(180000) }); if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer()); if (bytes.length !== info.size || createHash('sha1').update(bytes).digest('hex') !== info.sha1) throw new Error('Mojang size/SHA-1 verification failed');
  await writeFile(file + '.tmp', bytes); await rename(file + '.tmp', file);
}
async function extract(jar, dest) {
  await mkdir(dest, { recursive: true });
  await new Promise((ok, bad) => yauzl.open(jar, { lazyEntries: true, strictFileNames: true }, (error, zip) => {
    if (error || !zip) { bad(error); return; } let done = false, size = 0;
    const fail = e => { if (!done) { done = true; zip.close(); bad(e); } };
    zip.on('error', fail); zip.on('end', () => { if (!done) { done = true; ok(); } });
    zip.on('entry', e => { (async () => {
      if (!/^(?:version\.json|pack\.mcmeta|assets\/minecraft\/(?:blockstates|models)\/.*\.json|assets\/minecraft\/textures\/.*\.png(?:\.mcmeta)?)$/.test(e.fileName)) { zip.readEntry(); return; }
      if (e.fileName.split('/').includes('..') || (size += e.uncompressedSize) > 1024 * 1024 * 1024) throw new Error('Invalid client archive');
      const file = join(dest, e.fileName); await mkdir(dirname(file), { recursive: true });
      await new Promise((resolve, reject) => zip.openReadStream(e, (err, stream) => { if (err || !stream) { reject(err); return; } pipeline(stream, createWriteStream(file)).then(resolve, reject); })); zip.readEntry();
    })().catch(fail); }); zip.readEntry();
  }));
}
const manifest = await json('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json');
for (const version of versions.length ? versions : ['1.21.1', '1.20.1']) {
  const entry = manifest.versions.find(v => v.id === version); if (!entry) throw new Error('Version not in official Mojang manifest');
  const metadata = await json(entry.url), client = join(root, version + '.jar'), directory = join(root, version);
  await download(metadata.downloads.client, client); await extract(client, directory);
  if (args.includes('--reports')) {
    const server = join(root, version + '-server.jar'), work = join(root, version + '-datagen'); await download(metadata.downloads.server, server); await mkdir(work, { recursive: true });
    // Only official Mojang data generation is executed; no loader or third-party mod code.
    await new Promise((ok, bad) => {
      const child = spawn('java', ['-DbundlerMainClass=net.minecraft.data.Main', '-jar', server, '--reports', '--output', join(work, 'generated')], { cwd: work, stdio: 'inherit' });
      const timer = setTimeout(() => { child.kill(); bad(new Error('Java data generation timed out')); }, 300000);
      child.on('error', e => { clearTimeout(timer); bad(e); }); child.on('exit', code => { clearTimeout(timer); code === 0 ? ok() : bad(new Error(`Java data generation exited ${code}`)); });
    });
    await mkdir(join(directory, 'reports'), { recursive: true });
    await copyFile(join(work, 'generated', 'reports', 'blocks.json'), join(directory, 'reports', 'blocks.json'));
    await rm(work, { recursive: true, force: true });
  }
  await writeFile(join(directory, 'dynamicx-source.json'), JSON.stringify({ version, url: metadata.downloads.client.url, sha1: metadata.downloads.client.sha1, dataVersion: JSON.parse(await readFile(join(directory, 'version.json'), 'utf8')).world_version }, null, 2));
  console.log(`Ready: ${directory}. Copyrighted assets stay local and are excluded from source/world exports and default binary builds; optional private resource bundles require explicit configuration.`);
}
