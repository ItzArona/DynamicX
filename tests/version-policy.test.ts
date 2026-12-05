import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Service } from '../apps/server/src/service.js';
import { LATEST_VERSION } from '../apps/server/src/types.js';
import { testRoot, resourceDescription, useNativeTestEngine } from './support/environment.js';

async function fixture(withResources=true) {
  useNativeTestEngine();
  const data=await mkdtemp(join(tmpdir(),'dynamicx-version-policy-'));
  const service=new Service(withResources?testRoot:join(data,'empty-workspace'),data,19480);
  await service.init();
  return {service,data,async close(){service.close();await rm(data,{recursive:true,force:true});}};
}

// Deliberately small test dictionaries; these are not replacements for either official pack.
async function registerDictionary(service:Service,data:string,version:string,modern:boolean) {
  const root=join(data,'test-dictionary-'+version),vanilla=join(root,'vanilla');
  await mkdir(join(vanilla,'textures'),{recursive:true});
  await writeFile(join(vanilla,'blocks.json'),JSON.stringify({air:{},stone:{},chest:{},...(modern?{copper_bulb:{}}:{})}));
  await writeFile(join(vanilla,'textures/terrain_texture.json'),JSON.stringify({texture_data:{}}));
  await service.call('resource_import',{version,path:root});
}

test(`project versions adapt one layered source: ${resourceDescription}`,async()=>{
  const f=await fixture();try{
    const s=f.service,registryBefore=await readFile(join(f.data,'resources.json'),'utf8');
    const latest=await s.call('project_create',{name:'默认版本'});
    assert.equal(latest.project.version,LATEST_VERSION);
    assert.equal(latest.versionInfo.recommended,true);
    assert.equal(latest.versionInfo.resourceVersion,LATEST_VERSION);
    assert.equal(latest.versionInfo.resourceMode,'exact');
    assert.equal(s.status().recommendedVersion,LATEST_VERSION);
    assert.equal(s.status().versionPolicy,'latest-unless-explicit');
    const versions=(await s.call('resource_versions',{})).result;
    assert.deepEqual(versions.filter((v:any)=>v.recommended).map((v:any)=>v.version),[LATEST_VERSION]);
    const old=await s.call('project_create',{name:'用户指定旧版',version:'1.20.12.01'}),projectId=old.project.id;
    assert.equal(old.project.version,'1.20.12.01');assert.equal(old.versionInfo.recommended,false);
    assert.equal(old.versionInfo.available,true);assert.equal(old.versionInfo.resourceVersion,LATEST_VERSION);assert.equal(old.versionInfo.resourceMode,'shared');
    for(const name of ['minecraft:stone','minecraft:cherry_planks']){
      const definition=(await s.call('resource_block',{projectId,name})).result;
      assert.equal(definition.available,true);assert.equal(definition.version,'1.20.12.01');
      assert.equal(definition.resourceVersion,LATEST_VERSION);assert.equal(definition.resourceMode,'shared');assert.equal(Object.keys(definition.faces).length,6);
    }
    const search=(await s.call('resource_search',{projectId,q:'cherry_planks'})).result;
    assert.equal(search.version,'1.20.12.01');assert(search.blocks.some((block:any)=>block.name==='minecraft:cherry_planks'));
    await s.call('block_batch',{projectId,blocks:[{pos:[0,0,0],name:'minecraft:stone'},{pos:[1,0,0],name:'minecraft:cherry_planks'}]});
    const preview=await s.preview(await s.store.get(projectId));assert.deepEqual(preview.missing,[]);assert.equal(Object.keys(preview.definitions).length,2);
    for(const definition of Object.values(preview.definitions))assert.equal(Object.keys(definition.faces).length,6);
    for(const name of ['minecraft:copper_bulb','minecraft:pale_oak_planks']){
      assert.equal((await s.call('resource_block',{projectId,name})).result.available,false);
      assert.equal((await s.call('resource_search',{projectId,q:name.slice('minecraft:'.length)})).result.total,0);
      await assert.rejects(s.call('block_set',{projectId,pos:[2,0,0],block:{name}}),new RegExp(name));
      assert.equal((await s.call('resource_block',{projectId:latest.project.id,name})).result.available,true);
    }
    assert.equal((await s.store.get(projectId)).blocks.length,2);
    await s.call('entity_add',{projectId,entity:{id:'prompt-authorized',identifier:'minecraft:pig',pos:[0,1,0]}});
    assert.equal((await s.store.get(projectId)).entities.length,1);
    const context=(await s.call('project_context',{projectId})).result;
    assert.equal(context.versionInfo.available,true);assert.equal(context.versionInfo.resourceMode,'shared');assert.equal(context.project.version,'1.20.12.01');
    // Target adaptation must not invent an old source registration or copy resource trees.
    assert.equal(await readFile(join(f.data,'resources.json'),'utf8'),registryBefore);
    assert.deepEqual(JSON.parse(registryBefore).map((entry:any)=>entry.version),[LATEST_VERSION]);
    assert(!(await readdir(f.data)).includes('resources'));
    await assert.rejects(s.call('project_create',{name:'未知版本',version:'1.99.0'}),/Invalid arguments/);
  }finally{await f.close();}
});

test('completely absent source resources remain unknown instead of claiming shared support',async()=>{
  const f=await fixture(false);try{
    const s=f.service,old=await s.call('project_create',{name:'无资源旧版',version:'1.20.12.01'}),projectId=old.project.id;
    assert.equal(old.versionInfo.available,false);assert.equal(old.versionInfo.resourceMode,'missing');assert.equal(old.versionInfo.resourceVersion,null);
    const definition=(await s.call('resource_block',{projectId,name:'minecraft:stone'})).result;
    assert.equal(definition.available,null);assert.equal(definition.version,'1.20.12.01');assert.deepEqual(definition.faces,{});
    await assert.rejects(s.call('block_set',{projectId,pos:[0,0,0],block:{name:'minecraft:stone'}}),/resource_import/);
    assert.equal((await s.store.get(projectId)).blocks.length,0);
    await s.call('entity_add',{projectId,entity:{id:'prompt-authorized',identifier:'minecraft:pig',pos:[0,1,0]}});
    assert.equal((await s.store.get(projectId)).entities.length,1);
  }finally{await f.close();}
});

test('project palette governs batch edits, terrain, imports, assets and export without confusing missing textures with missing IDs',async()=>{
  const f=await fixture();try{
    const s=f.service;
    await registerDictionary(s,f.data,LATEST_VERSION,true);
    await registerDictionary(s,f.data,'1.20.12.01',false);
    const oldId=(await s.call('project_create',{name:'旧版建筑',version:'1.20.12.01'})).project.id;
    const newId=(await s.call('project_create',{name:'新版模块'})).project.id;
    const search=(await s.call('resource_search',{projectId:oldId,version:LATEST_VERSION,q:'copper'})).result;
    assert.equal(search.version,'1.20.12.01');assert.equal(search.total,0);
    const newSearch=(await s.call('resource_search',{projectId:newId,q:'copper'})).result;
    assert.equal(newSearch.version,LATEST_VERSION);assert.equal(newSearch.blocks[0].name,'minecraft:copper_bulb');
    assert.equal((await s.call('resource_block',{projectId:oldId,name:'minecraft:copper_bulb'})).result.available,false);
    // The chest exists in the dictionary even though this fixture contains no model/texture.
    await s.call('block_set',{projectId:oldId,pos:[0,0,0],block:{name:'minecraft:chest'}});
    const before=await s.store.get(oldId);
    await assert.rejects(s.call('block_batch',{projectId:oldId,blocks:[{pos:[1,0,0],name:'minecraft:stone'},{pos:[2,0,0],name:'minecraft:copper_bulb'}]}),/copper_bulb/);
    assert.deepEqual(await s.store.get(oldId),before);
    await assert.rejects(s.call('terrain_heightmap',{projectId:oldId,origin:[0,0,0],heights:[[3]],block:{name:'minecraft:stone'},surface:{name:'minecraft:copper_bulb'}}),/copper_bulb/);
    assert.deepEqual(await s.store.get(oldId),before);
    await s.call('block_set',{projectId:newId,pos:[0,0,0],block:{name:'minecraft:copper_bulb'}});
    const exported=(await s.call('export_structure',{projectId:newId})).result;
    const base64=(await readFile(exported.path)).toString('base64');
    await assert.rejects(s.call('import_structure',{projectId:oldId,base64,origin:[8,0,0]}),/copper_bulb/);
    const asset=(await s.call('asset_library',{projectId:newId,scope:'global',action:'save',name:'新版模块'})).result.asset;
    await assert.rejects(s.call('asset_library',{projectId:oldId,scope:'global',action:'instantiate',id:asset.id,origin:[12,0,0]}),/Asset target.*does not match project/);
    assert.deepEqual(await s.store.get(oldId),before);
    const valid=(await s.call('project_validate',{projectId:oldId})).result;
    assert.equal(valid.valid,true);assert.deepEqual(valid.unavailableBlocks,[]);assert(valid.missingTextures.includes('minecraft:chest'));
    // Older persisted projects can be inspected and repaired, but not silently exported with bad IDs.
    const legacy=await s.store.get(oldId);legacy.blocks.push({pos:[3,0,0],name:'minecraft:copper_bulb',states:{}});await s.store.save(legacy);
    const invalid=(await s.call('project_validate',{projectId:oldId})).result;
    assert.equal(invalid.valid,false);assert.equal(invalid.structuralValid,true);assert.equal(invalid.unavailableBlocks[0].name,'minecraft:copper_bulb');
    await assert.rejects(s.call('export_structure',{projectId:oldId}),/copper_bulb/);
    const legacyAsset=(await s.call('asset_library',{projectId:oldId,scope:'project',action:'save',name:'旧库模块',from:[3,0,0],to:[3,0,0]})).result.asset;
    await s.call('block_remove',{projectId:oldId,pos:[3,0,0]});
    await assert.rejects(s.call('asset_library',{projectId:oldId,scope:'project',action:'instantiate',id:legacyAsset.id,origin:[4,0,0]}),/copper_bulb/);
    assert.equal((await s.call('project_validate',{projectId:oldId})).result.valid,true);
    await s.call('export_structure',{projectId:oldId});
  }finally{await f.close();}
});

test('project search paginates compatible Addon overrides once and rejects enabling packs above the target version',async()=>{
  const f=await fixture();try{
    const s=f.service;
    await registerDictionary(s,f.data,LATEST_VERSION,true);
    await registerDictionary(s,f.data,'1.20.12.01',false);
    const latestId=(await s.call('project_create',{name:'扩展目录'})).project.id;
    const oldId=(await s.call('project_create',{name:'旧版扩展目录',version:'1.20.12.01'})).project.id;
    const pack=join(f.data,'modern-addon');await mkdir(pack,{recursive:true});
    await writeFile(join(pack,'manifest.json'),JSON.stringify({format_version:2,header:{name:'Modern overrides',uuid:randomUUID(),version:[1,0,0],min_engine_version:[1,26,0]},modules:[{type:'resources',uuid:randomUUID(),version:[1,0,0]}]}));
    await writeFile(join(pack,'blocks.json'),JSON.stringify({'minecraft:stone':{},'test:custom':{}}));
    const addon=(await s.call('addon_manage',{projectId:latestId,action:'import',path:pack})).result.addon;
    const all=(await s.call('resource_search',{projectId:latestId})).result;
    assert.equal(all.total,4);assert.equal(all.blocks.filter((block:any)=>block.name==='minecraft:stone').length,1);
    assert.match(all.blocks.find((block:any)=>block.name==='minecraft:stone').source,/Addon/);
    const paged=[];for(let offset=0;offset<all.total;offset++){
      const page=(await s.call('resource_search',{projectId:latestId,offset,limit:1})).result;
      assert.equal(page.total,all.total);assert.equal(page.version,LATEST_VERSION);paged.push(page.blocks[0].name);
    }
    assert.deepEqual(paged,all.blocks.map((block:any)=>block.name));
    await assert.rejects(s.call('addon_manage',{projectId:oldId,action:'enable',id:addon.id}),/incompatible/);
    const listed=(await s.call('addon_manage',{projectId:oldId,action:'list'})).result.addons[0];
    assert.equal(listed.compatible,false);assert.equal(listed.enabled,false);
    assert.equal((await s.call('resource_search',{projectId:oldId,q:'test:'})).result.total,0);
    const historical=await s.store.get(oldId);historical.metadata.enabledAddons=[addon.id];await s.store.save(historical);
    const fallback=(await s.call('resource_block',{projectId:oldId,name:'minecraft:stone'})).result;
    assert.equal(fallback.available,true);assert(!fallback.source.startsWith('Addon:'));
    await s.call('block_set',{projectId:oldId,pos:[0,0,0],block:{name:'minecraft:stone'}});
    await assert.rejects(s.call('block_set',{projectId:oldId,pos:[1,0,0],block:{name:'test:custom'}}),/incompatible/);
    await s.call('block_set',{projectId:latestId,pos:[0,0,0],block:{name:'test:custom'}});
    await s.call('addon_manage',{projectId:latestId,action:'disable',id:addon.id});
    await assert.rejects(s.call('region_copy',{projectId:latestId,from:[0,0,0],to:[0,0,0],offset:[1,0,0]}),/test:custom/);
    assert.equal((await s.store.get(latestId)).blocks.length,1);
  }finally{await f.close();}
});
