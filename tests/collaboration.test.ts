import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm,readFile,writeFile,mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Service } from '../apps/server/src/service.js';
import { unzipSync } from 'fflate';

test('human annotations reach LLM context; global assets rotate and preserve NBT across projects',{timeout:120000},async()=>{
  const data=await mkdtemp(join(tmpdir(),'mcbuild-collab-'));process.env.MCBUILD_ENGINE=join(process.cwd(),'target/debug/mcbuild-engine');const s=new Service(process.cwd(),data,19478);await s.init();
  try{
    const projectId=(await s.call('project_create',{name:'模块库来源',version:'1.26.0.2'})).project.id;
    await s.call('block_set',{projectId,pos:[0,0,0],block:{name:'minecraft:chest',states:{facing_direction:2}}});
    await s.call('nbt_container',{projectId,pos:[0,0,0],items:[{slot:0,name:'minecraft:diamond',count:4}]});
    await s.call('block_set',{projectId,pos:[2,0,0],block:{name:'minecraft:stone'}});
    await s.call('annotation',{projectId,action:'add',kind:'region',from:[3,2,1],to:[0,0,0],text:'此区域增加一层'});
    const context=(await s.call('project_context',{projectId})).result;assert.equal(context.markers[0].text,'此区域增加一层');assert.deepEqual(context.markers[0].from,[0,0,0]);
    const asset=(await s.call('asset_library',{action:'save',projectId,scope:'global',name:'带预置箱模块',from:[0,0,0],to:[2,0,0],tags:['入口']})).result.asset;assert.equal(asset.blockCount,2);
    const dest=(await s.call('project_create',{name:'模块复用目标',version:'1.26.0.2'})).project.id;
    await s.call('asset_library',{action:'instantiate',projectId:dest,scope:'global',id:asset.id,origin:[10,5,10],rotation:90});
    const blocks=(await s.store.get(dest)).blocks;assert.equal(blocks.length,2);const chest=blocks.find(b=>b.name==='minecraft:chest')!;assert.equal(chest.states.facing_direction,5);assert(chest.nbt?.Items);assert.deepEqual(chest.pos,[10,5,10]);
    assert.equal((await s.call('project_context',{projectId:dest})).result.globalAssets.length,1);
    const png=await readFile('MinecraftBE-Resources/resource_packs/vanilla/textures/blocks/stone.png');const ref=await s.collaboration.addReference(projectId,'官方石材参考',png,'image/png');
    assert.equal((await s.call('project_context',{projectId})).result.references[0].id,ref.reference.id);assert.deepEqual((await s.collaboration.reference(ref.reference.id)).bytes,png);
    await assert.rejects(s.collaboration.addReference(projectId,'bad',Buffer.from('<svg>'),'image/png'));
  }finally{s.close();await rm(data,{recursive:true,force:true});}
});

test('enabled custom addon blocks resolve and are bundled into mcworld',{timeout:120000},async()=>{
  const data=await mkdtemp(join(tmpdir(),'mcbuild-addon-service-'));process.env.MCBUILD_ENGINE=join(process.cwd(),'target/debug/mcbuild-engine');const s=new Service(process.cwd(),data,19479);await s.init();
  try{
    const pack=join(data,'fixture');await mkdir(join(pack,'textures/blocks'),{recursive:true});await writeFile(join(pack,'manifest.json'),JSON.stringify({format_version:2,header:{name:'自定义官方贴图测试',description:'测试 RP',uuid:'9fab9c98-14e8-4e1d-a4d0-94e631972111',version:[1,0,0],min_engine_version:[1,20,0]},modules:[{type:'resources',uuid:'9fab9c98-14e8-4e1d-a4d0-94e631972112',version:[1,0,0]}]}));
    await writeFile(join(pack,'blocks.json'),JSON.stringify({'test:stone':{textures:'test_stone'}}));await writeFile(join(pack,'textures/terrain_texture.json'),JSON.stringify({texture_data:{test_stone:{textures:'textures/blocks/test_stone'}}}));
    await writeFile(join(pack,'textures/blocks/test_stone.png'),await readFile('MinecraftBE-Resources/resource_packs/vanilla/textures/blocks/stone.png'));
    const projectId=(await s.call('project_create',{name:'Addon 测试',version:'1.26.0.2'})).project.id;
    const imported=await s.call('addon_manage',{projectId,action:'import',path:pack});assert(imported.result.addon.id);
    await s.call('block_set',{projectId,pos:[0,0,0],block:{name:'test:stone'}});
    const preview=await s.preview(await s.store.get(projectId));assert.deepEqual(preview.missing,[]);assert(preview.definitions['test:stone|{}'].faces.up!.startsWith('/api/addon-textures/'));
    const world=(await s.call('export_world',{projectId})).result;const files=unzipSync(await readFile(world.path));assert(files['world_resource_packs.json']);assert(Object.keys(files).some(k=>k.startsWith('resource_packs/')&&k.endsWith('test_stone.png')));
    await s.call('addon_manage',{projectId,action:'disable',id:imported.result.addon.id});assert((await s.preview(await s.store.get(projectId))).missing.includes('test:stone'));
  }finally{s.close();await rm(data,{recursive:true,force:true});}
});
