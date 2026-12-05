import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { zipSync } from 'fflate';
import { Addons } from '../apps/server/src/addons.js';
import type { Project } from '../apps/server/src/types.js';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jIjcAAAAASUVORK5CYII=','base64');
const project=():Project=>({id:randomUUID(),name:'Addon test',version:'1.26.0.2',createdAt:'',updatedAt:'',blocks:[],entities:[],metadata:{}});
const json=(value:unknown)=>Buffer.from(JSON.stringify(value));
function pack(type:'resources'|'data',uuid:string){return {format_version:2,header:{name:type==='resources'?'Original RP':'Workshop BP',description:'User supplied addon',uuid,version:[1,0,0],min_engine_version:[1,20,0]},modules:[{type,uuid:randomUUID(),version:[1,0,0]}]};}
async function fixture(){const root=await mkdtemp(join(tmpdir(),'dynamicx-addon-'));const source=join(root,'source');await mkdir(join(source,'BP/blocks'),{recursive:true});await mkdir(join(source,'RP/textures/blocks'),{recursive:true});const bp=randomUUID(),rp=randomUUID();await writeFile(join(source,'BP/manifest.json'),json(pack('data',bp)));await writeFile(join(source,'RP/manifest.json'),json(pack('resources',rp)));await writeFile(join(source,'RP/textures/blocks/stone.png'),png);await writeFile(join(source,'RP/textures/blocks/glow.png'),png);await writeFile(join(source,'RP/textures/terrain_texture.json'),json({texture_data:{workshop_stone:{textures:'textures/blocks/stone'},workshop_glow:{textures:'textures/blocks/glow'}}}));await writeFile(join(source,'BP/blocks/carved.json'),json({'minecraft:block':{description:{identifier:'workshop:carved',states:{'workshop:lit':[false,true]}},components:{'minecraft:geometry':'geometry.full_block','minecraft:material_instances':{'*':{texture:'workshop_stone',render_method:'opaque'}}},permutations:[{condition:"q.block_state('workshop:lit') == true",components:{'minecraft:material_instances':{'*':{texture:'workshop_glow',render_method:'blend'}}}}]}}));const addons=new Addons(join(root,'data'));await addons.init();return {root,source,addons,bp,rp};}

test('imports original packs, resolves custom identifiers/permutations, persists enablement and exports world bindings',async()=>{
 const f=await fixture();try{
  const info=await f.addons.import(f.source);assert.equal(info.blockCount,1);assert.equal(info.packs.length,2);const p=project();assert.equal(await f.addons.definition(p,'workshop:carved'),undefined);
  await f.addons.setEnabled(p,info.id,true);const definition=await f.addons.definition(p,'workshop:carved');assert.ok(definition);assert.equal(definition.warning,undefined);assert.equal(Object.keys(definition.faces).length,6);assert.match(definition.faces.up!,/stone\.png$/);
  const lit=await f.addons.definition(p,'workshop:carved',{'workshop:lit':true});assert.match(lit!.faces.up!,/glow\.png$/);assert.equal(lit!.transparent,true);
  const texturePath=definition.faces.up!.split('/').slice(4).join('/');assert.deepEqual(await f.addons.texture(info.id,texturePath),png);
  assert.deepEqual((await f.addons.search(p,'carved')).map(b=>b.name),['workshop:carved']);const files=await f.addons.exportedFiles(p);
  assert.deepEqual(files[`resource_packs/dynamicx_${f.rp}/textures/blocks/stone.png`],png);assert.ok(files[`behavior_packs/dynamicx_${f.bp}/blocks/carved.json`]);assert.deepEqual(JSON.parse(Buffer.from(files['world_behavior_packs.json']).toString()),[{pack_id:f.bp,version:[1,0,0]}]);
  const restored=new Addons(join(f.root,'data'));await restored.init();assert.equal((await restored.list(p)).addons[0].enabled,true);await restored.remove(p,info.id);assert.equal((await restored.list(p)).addons[0].enabled,false);assert.equal((await restored.list(p)).addons.length,1);
 }finally{await rm(f.root,{recursive:true,force:true});}
});

test('nested .mcaddon containing .mcpack files extracts exact original PNG and preserves manifests',async()=>{
 const f=await fixture();try{
  const bp=zipSync({'manifest.json':await readFile(join(f.source,'BP/manifest.json')),'blocks/carved.json':await readFile(join(f.source,'BP/blocks/carved.json'))});
  const rp=zipSync({'manifest.json':await readFile(join(f.source,'RP/manifest.json')),'textures/terrain_texture.json':await readFile(join(f.source,'RP/textures/terrain_texture.json')),'textures/blocks/stone.png':png,'textures/blocks/glow.png':png});
  const archive=join(f.root,'workshop.mcaddon');await writeFile(archive,zipSync({'behavior.mcpack':bp,'resource.mcpack':rp}));const info=await f.addons.import(archive);const p=project();await f.addons.setEnabled(p,info.id,true);assert.equal((await f.addons.search(p)).length,1);const output=await f.addons.exportedFiles(p);assert.deepEqual(output[`behavior_packs/dynamicx_${f.bp}/manifest.json`],await readFile(join(f.source,'BP/manifest.json')));
 }finally{await rm(f.root,{recursive:true,force:true});}
});

test('unsupported custom geometry and Molang never silently render a cube',async()=>{
 const f=await fixture();try{
  await writeFile(join(f.source,'BP/blocks/geo.json'),json({'minecraft:block':{description:{identifier:'workshop:custom_mesh'},components:{'minecraft:geometry':'geometry.workshop_mesh','minecraft:material_instances':{'*':{texture:'workshop_stone'}}}}}));
  await writeFile(join(f.source,'BP/blocks/molang.json'),json({'minecraft:block':{description:{identifier:'workshop:dynamic'},components:{'minecraft:material_instances':{'*':{texture:'workshop_stone'}}},permutations:[{condition:'query.time_of_day > 0.5',components:{}}]}}));
  const info=await f.addons.import(f.source);const p=project();await f.addons.setEnabled(p,info.id,true);for(const name of ['workshop:custom_mesh','workshop:dynamic']){const definition=await f.addons.definition(p,name);assert.ok(definition!.warning);assert.deepEqual(definition!.faces,{});}assert.equal(Object.keys(await f.addons.exportedFiles(p)).filter(x=>x.endsWith('.json')).length,8);
 }finally{await rm(f.root,{recursive:true,force:true});}
});

test('rejects ZIP traversal and local symlinks; texture endpoint cannot read arbitrary files',async()=>{
 const f=await fixture();try{
  const archive=join(f.root,'bad.mcaddon');await writeFile(archive,zipSync({'../escaped.txt':Buffer.from('bad')}));await assert.rejects(f.addons.import(archive),/relative path|path/);
  const link=join(f.source,'RP/linked-pack');await symlink(join(f.source,'BP'),link,process.platform==='win32'?'junction':'dir');await assert.rejects(f.addons.import(f.source),/symbolic links/);await rm(link);
  const info=await f.addons.import(f.source);await assert.rejects(f.addons.texture(info.id,'0/../../registry.json'),/path/);await assert.rejects(f.addons.texture(info.id,'0/manifest.json'),/path/);
  assert.equal((await f.addons.list(project())).addons.length,1);
 }finally{await rm(f.root,{recursive:true,force:true});}
});

test('resource-only legacy blocks resolve their declared per-face textures',async()=>{
 const f=await fixture();try{await rm(join(f.source,'BP'),{recursive:true});await writeFile(join(f.source,'RP/blocks.json'),json({'workshop:legacy':{textures:{up:'workshop_glow',down:'workshop_stone',side:'workshop_stone'}}}));const info=await f.addons.import(f.source);const p=project();await f.addons.setEnabled(p,info.id,true);const d=await f.addons.definition(p,'workshop:legacy');assert.match(d!.faces.up!,/glow\.png$/);assert.match(d!.faces.west!,/stone\.png$/);}finally{await rm(f.root,{recursive:true,force:true});}
});

test('separately imported behavior/resource mcpack directories resolve enabled dependency textures',async()=>{
 const f=await fixture();try{
  const behavior=await f.addons.import(join(f.source,'BP')),resource=await f.addons.import(join(f.source,'RP')),p=project();
  await f.addons.setEnabled(p,behavior.id,true);assert.ok((await f.addons.definition(p,'workshop:carved'))!.warning);
  await f.addons.setEnabled(p,resource.id,true);const d=await f.addons.definition(p,'workshop:carved');assert.equal(d!.warning,undefined);assert.match(d!.faces.up!,new RegExp(resource.id));
  await f.addons.setEnabled(p,resource.id,false);assert.ok((await f.addons.definition(p,'workshop:carved'))!.warning);
 }finally{await rm(f.root,{recursive:true,force:true});}
});
