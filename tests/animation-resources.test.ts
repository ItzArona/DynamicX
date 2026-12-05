import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { zipSync } from 'fflate';
import { brarchive } from '../apps/server/src/brarchive.js';
import { textureAnimation } from '../apps/server/src/texture-animation.js';
import { unpackResources } from '../apps/server/src/bundled-resources.js';
import { collectResourceBundle } from '../scripts/resource-bundle.mjs';
import { createSyntheticTestRoot } from './support/synthetic-resources.mjs';
import { Resources } from '../apps/server/src/resources.js';
import { spriteFrame, railNetwork, minecartPath, pathSample, entityMotion } from '../apps/web/src/animation.js';
import type { Block, Entity } from '../apps/web/src/types.js';

function archive(name:string,content:Buffer) {
  const bytes=Buffer.alloc(272+content.length);Buffer.from('7d2725b1a0527026','hex').copy(bytes);bytes.writeUInt32LE(1,8);bytes.writeUInt32LE(1,12);bytes[16]=Buffer.byteLength(name);bytes.write(name,17);bytes.writeUInt32LE(content.length,268);content.copy(bytes,272);return bytes;
}

test('brarchive preserves binary entries and rejects traversal, bad versions and truncated offsets',()=>{
  const png=Buffer.from([137,80,78,71,0,255]),bytes=archive('stone.png',png);
  assert.deepEqual(brarchive(bytes),[{name:'stone.png',bytes:png}]);assert.throws(()=>brarchive(archive('../evil.png',png)),/Unsafe/);
  assert.throws(()=>brarchive(bytes.subarray(0,-1)),/range/);const bad=Buffer.from(bytes);bad.writeUInt32LE(2,12);assert.throws(()=>brarchive(bad),/header/);
  assert.deepEqual(brarchive(archive('empty.json',Buffer.alloc(0))),[]);
});

test('sprite metadata keeps frame order, duration and grid dimensions; no guessed animation',()=>{
  const meta=textureAnimation({animation:{frametime:2,frames:[2,{index:0,time:4},1]}},'java')!;
  assert.equal(spriteFrame(meta,16,64,0)?.index,2);assert.equal(spriteFrame(meta,16,64,.1)?.index,0);assert.equal(spriteFrame(meta,16,64,.3)?.index,1);assert.equal(spriteFrame(meta,16,64,.4)?.index,2);
  assert.equal(textureAnimation({animation:{frames:[-1]}},'java'),undefined);
  assert.equal(textureAnimation({ticks_per_frame:0},'bedrock'),undefined);
  assert.equal(spriteFrame(meta,16,16,0),null);
  assert.deepEqual(spriteFrame({ticksPerFrame:1,width:16,height:16},32,32,.05),{x:.5,y:.5,width:.5,height:.5,index:1});
});

test('minecarts follow connected edition-specific rails and stop at gaps without changing entities',()=>{
  const blocks:Block[]=Array.from({length:4},(_,x)=>({pos:[x,0,0],name:'minecraft:rail',states:{rail_direction:1}}));
  const cart:Entity={id:'cart',identifier:'minecraft:minecart',pos:[.5,.1,.5]},copy=structuredClone(cart),path=minecartPath(cart,railNetwork(blocks));
  assert.equal(path.length,5);assert.deepEqual(pathSample(path,1).pos,[2,.1,.5]);assert.deepEqual(pathSample(path,3).pos,[2,.1,.5]);assert.deepEqual(cart,copy);
  assert.equal(minecartPath(cart,railNetwork([blocks[0],blocks[2]])).length,2);
  assert.deepEqual(entityMotion({...cart,nbt:{Motion:{type:'list',value:[{type:'double',value:.1},{type:'double',value:0},{type:'double',value:0}]}}}),[.1,0,0]);
});

test('resource bundles deduplicate bytes, reject executables and restore portable targets',async()=>{
  const root=await mkdtemp(join(tmpdir(),'dynamicx-bundle-'));
  try {
    await createSyntheticTestRoot(root);const packs=join(root,'MinecraftBE-Resources/resource_packs');
    await writeFile(join(packs,'malicious.class'),'not an asset');
    const config=join(root,'bundle.json');await writeFile(config,JSON.stringify({acknowledgeAssetLicenses:true,packs:[{edition:'bedrock',version:'1.26.62.1',path:packs},{edition:'bedrock',version:'1.26.0.2',path:packs}]}));
    const bundle=await collectResourceBundle(config);assert(bundle.info.uniqueFiles<bundle.info.files);const data=join(root,'data');
    const restored=await unpackResources(bundle.bytes,data);assert.equal(restored.length,2);assert.deepEqual(await unpackResources(bundle.bytes,data),restored);
    assert((await readFile(join(restored[0].path,'vanilla/blocks.json'),'utf8')).includes('stone'));
    await assert.rejects(readFile(join(restored[0].path,'malicious.class')));
    await assert.rejects(unpackResources(Buffer.from(zipSync({'bad/path':Buffer.from('bad')})),data),/entry/);
    await writeFile(config,JSON.stringify({packs:[]}));await assert.rejects(collectResourceBundle(config),/Licenses/);
  }finally{await rm(root,{recursive:true,force:true});}
});

test('APK archive textures override loose copies and expose animation without crossing catalogs',async()=>{
  const root=await mkdtemp(join(tmpdir(),'dynamicx-br-'));
  try{
    const prefix='assets/assets/resource_packs/vanilla/',contents:Record<string,Uint8Array>={};
    contents[prefix+'blocks.json']=Buffer.from(JSON.stringify({stone:{textures:'stone'},water:{textures:'water'}}));
    contents[prefix+'textures/terrain_texture.json']=Buffer.from(JSON.stringify({texture_data:{stone:{textures:'textures/blocks/stone'},water:{textures:'textures/blocks/water'}}}));
    contents[prefix+'textures/flipbook_textures.json']=Buffer.from(JSON.stringify([{atlas_tile:'water',flipbook_texture:'textures/blocks/water',ticks_per_frame:2}]));
    contents[prefix+'textures/blocks/stone.png']=Buffer.from('loose');
    contents[prefix+'__brarchive/textures/blocks.brarchive']=archive('stone.png',Buffer.from('archived'));
    contents[prefix+'textures/blocks/water.png']=Buffer.from('water');
    const apk=join(root,'1.26.62.1_v8a.apk');await writeFile(apk,zipSync(contents));
    const r=new Resources(join(root,'empty'),join(root,'data'));await r.init();await r.import('1.26.62.1',apk);
    const stone=await r.definition('1.26.62.1','minecraft:stone');assert.equal(stone.available,true);
    assert.equal((await r.texture('1.26.62.1','vanilla/textures/blocks/stone.png')).toString(),'archived');
    assert.equal((await r.definition('1.26.62.1','minecraft:water')).animations?.up.ticksPerFrame,2);
    assert.equal((await r.definition('1.21.1','minecraft:stone')).available,null);
    await assert.rejects(r.import('1.26.0.2',apk),/declares version/);
  }finally{await rm(root,{recursive:true,force:true});}
});
