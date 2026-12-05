import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { dirname, join, resolve, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { zipSync } from 'fflate';

const targets = { bedrock:['1.26.62.1','1.26.0.2','1.20.12.01'], java:['1.21.1','1.20.1'] };
export const acceptedResource = (edition, name) => edition === 'bedrock'
  ? /^vanilla(?:_[\d.]+)?\/(?:blocks\.json|manifest\.json|textures\/[a-zA-Z0-9_./-]+\.(?:json|png|tga))$/.test(name)
  : /^(?:version\.json|pack\.mcmeta|reports\/blocks\.json|assets\/[a-z0-9_.-]+\/(?:blockstates|models)\/[a-z0-9_./-]+\.json|assets\/[a-z0-9_.-]+\/textures\/[a-z0-9_./-]+\.png(?:\.mcmeta)?)$/.test(name);

export async function collectResourceBundle(configPath) {
  const config = JSON.parse(await readFile(configPath,'utf8'));
  if (config.acknowledgeAssetLicenses !== true) throw new Error('Set acknowledgeAssetLicenses=true only for resources you may bundle; private use does not grant redistribution rights');
  if (!Array.isArray(config.packs) || !config.packs.length || config.packs.length > 5) throw new Error('Resource bundle requires 1..5 packs');
  const blobs = new Map(), packs = [], seen = new Set(); let total = 0, count = 0;
  for (const pack of config.packs) {
    if (!targets[pack.edition]?.includes(pack.version) || seen.has(pack.version)) throw new Error('Invalid or duplicate resource target');
    seen.add(pack.version);
    const root = await realpath(resolve(dirname(configPath),pack.path)), files = {};
    async function walk(folder, depth = 0) {
      if (depth > 32) throw new Error('Resource nesting exceeds 32');
      for (const entry of await readdir(folder,{withFileTypes:true})) {
        if (entry.isSymbolicLink()) throw new Error('Linked resources cannot be embedded');
        const file = join(folder,entry.name);
        if (entry.isDirectory()) { await walk(file,depth+1); continue; }
        const name = relative(root,file).split(sep).join('/');
        if (!entry.isFile() || !acceptedResource(pack.edition,name)) continue;
        if (++count > 60000 || (await stat(file)).size > 64*1024*1024) throw new Error('Resource file budget exceeded');
        const bytes = await readFile(file), hash = createHash('sha256').update(bytes).digest('hex');
        if (!blobs.has(hash)) { total += bytes.length; if(total > 256*1024*1024)throw new Error('Unique resources exceed 256 MiB');blobs.set(hash,bytes); }
        files[name] = hash;
      }
    }
    await walk(root);
    if (!(pack.edition === 'java' ? files['version.json'] : files['vanilla/blocks.json'] && files['vanilla/textures/terrain_texture.json'])) throw new Error('Resource root is missing required version/catalog files: '+root);
    packs.push({edition:pack.edition,version:pack.version,files});
  }
  const manifest = {format:1,packs}, archive = {'manifest.json':Buffer.from(JSON.stringify(manifest))};
  for (const [hash, bytes] of blobs) archive['blobs/'+hash] = bytes;
  const bytes = Buffer.from(zipSync(archive,{level:6}));
  if(bytes.length>96*1024*1024)throw new Error('Compressed resource bundle exceeds 96 MiB');
  return {bytes,info:{targets:packs.map(p=>p.version),files:count,uniqueFiles:blobs.size,uniqueBytes:total,packedBytes:bytes.length}};
}
