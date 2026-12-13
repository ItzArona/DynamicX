#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { unzipSync } from 'fflate';
import { createSyntheticTestRoot } from '../tests/support/synthetic-resources.mjs';
import { PAYLOAD_MAGIC } from './protection/payload.mjs';
import { renamePortableDirectory, waitForProcessExit } from './binary-smoke-support.mjs';

// Keep the child outside the checkout with only its executable and test resources.
// Copying a worker, node_modules or WebUI alongside it would hide packaging regressions.
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const dist=resolve(root,process.env.DYNAMICX_DIST_DIR||'dist');
const filename=process.platform==='win32'?'dynamicx.exe':'dynamicx';
const sandbox=await realpath(await mkdtemp(join(tmpdir(),'dynamicx-binary-')));
const before=join(sandbox,'portable before'),after=join(sandbox,'portable after'),cwd=join(sandbox,'unrelated-cwd');
const env=Object.fromEntries(Object.entries(process.env).filter(([key,value])=>value!==undefined&&!key.startsWith('DYNAMICX_')&&key!=='NODE_OPTIONS'));
let connection,logs='';

function information(directory,args){
  const result=spawnSync(join(directory,filename),args,{cwd,env,encoding:'utf8',timeout:20000,maxBuffer:16*1024*1024});
  assert.ifError(result.error);assert.equal(result.status,0,result.stderr);
  return result.stdout.trim();
}
async function freePort(){
  const server=createServer();await new Promise((ok,bad)=>{server.once('error',bad);server.listen(0,'127.0.0.1',ok);});
  const port=server.address().port;await new Promise(ok=>server.close(ok));return port;
}
async function start(directory,port){
  const client=new Client({name:'dynamicx-binary-smoke',version:'1.0'});
  const transport=new StdioClientTransport({command:join(directory,filename),args:['--stdio','--port',String(port)],cwd,env,stderr:'pipe'});
  transport.stderr?.on('data',chunk=>{logs=(logs+chunk.toString()).slice(-16000);});
  connection={client,transport};
  await client.connect(transport);
  return {client,base:`http://127.0.0.1:${port}`};
}
async function stop(){
  if(!connection)return;
  const previous=connection,pid=previous.transport.pid;
  connection=undefined;
  try{await previous.client.close();}
  finally{await previous.transport.close();await waitForProcessExit(pid);}
}
async function tool(client,name,args){
  const response=await client.callTool({name,arguments:args});
  assert(!response.isError,`${name}: ${JSON.stringify(response)}`);
  assert(response.structuredContent,`${name} must provide structured output`);
  return response.structuredContent.result;
}
async function get(base,path){const response=await fetch(base+path,{signal:AbortSignal.timeout(15000)});assert.equal(response.status,200,path);return response;}
async function files(directory){
  const output=[];
  for(const entry of await readdir(directory,{withFileTypes:true})){const path=join(directory,entry.name);if(entry.isDirectory())output.push(...await files(path));else output.push(path);}
  return output;
}

try{
  await mkdir(before);await mkdir(cwd);
  await copyFile(join(dist,filename),join(before,filename));await chmod(join(before,filename),0o755);
  const version=JSON.parse(await readFile(join(root,'package.json'),'utf8')).version;
  assert.equal(information(before,['--version']),`DynamicX ${version}`);
  assert.match(information(before,['--help']),/--stdio/);
  const notices=information(before,['--licenses']);
  assert.match(notices,/Copyright 2026 ItzArona/);assert.match(notices,/All rights reserved/i);
  for(const path of ['LICENSE','THIRD-PARTY-NOTICES.txt'])assert(notices.includes((await readFile(join(dist,path),'utf8')).trim()),`Embedded ${path} must be complete`);
  const paths=JSON.parse(information(before,['--print-paths']));
  assert.equal(paths.root,before);assert.equal(paths.data,join(before,'.dynamicx'));assert.equal(paths.embedded,true);
  const config=JSON.parse(information(before,['--print-config']));
  assert.equal(config.mcpServers.dynamicx.command,join(before,filename));assert.deepEqual(config.mcpServers.dynamicx.args,['--stdio']);
  const custom=JSON.parse(information(before,['--print-config','--port','54321','--data-dir','my-data','--resources','my-resources'])).mcpServers.dynamicx;
  assert.deepEqual(custom.args,['--stdio','--port','54321','--data-dir',join(before,'my-data'),'--resources',join(before,'my-resources')]);
  assert.deepEqual(await readdir(before),[filename],'Information commands must not create data');
  const preload=join(cwd,'preload.cjs');
  await writeFile(preload,'process.stderr.write("DYNAMICX_PRELOAD_OK");');
  const diagnostic=spawnSync(join(before,filename),['--version'],{cwd,env:{...env,NODE_OPTIONS:'--require ./preload.cjs'},encoding:'utf8',timeout:20000});
  assert.ifError(diagnostic.error);assert.equal(diagnostic.status,0,diagnostic.stderr);assert.equal(diagnostic.stdout.trim(),`DynamicX ${version}`);
  assert.match(diagnostic.stderr,/DYNAMICX_PRELOAD_OK/);
  await rm(preload);
  const damagedDir=join(sandbox,'damaged');await mkdir(damagedDir);
  const damaged=join(damagedDir,filename),bytes=await readFile(join(before,filename));
  const offset=bytes.indexOf(PAYLOAD_MAGIC);assert(offset>=0,'Missing compressed payload');assert.equal(bytes.indexOf(PAYLOAD_MAGIC,offset+1),-1,'Ambiguous compressed payload');
  bytes[offset+PAYLOAD_MAGIC.length]^=1;await writeFile(damaged,bytes);await chmod(damaged,0o755);
  // macOS validates its code signature before JavaScript runs; refresh the test
  // copy's ad-hoc signature so this assertion reaches the payload verifier.
  if(process.platform==='darwin'){
    const signed=spawnSync('codesign',['--force','--sign','-',damaged],{encoding:'utf8'});
    assert.ifError(signed.error);assert.equal(signed.status,0,signed.stderr);
  }
  const rejected=spawnSync(damaged,['--version'],{cwd,env,encoding:'utf8',timeout:20000});
  assert.ifError(rejected.error);assert.equal(rejected.status,1,rejected.stderr);assert.match(rejected.stderr,/Payload integrity check failed/);assert.equal(rejected.stdout,'');
  assert.deepEqual(await readdir(damagedDir),[filename],'Tampered executable must not create data');
  assert.deepEqual(await readdir(before),[filename],'Packaging checks must not create data');
  const buildInfo=JSON.parse(await readFile(join(dist,'build-info.json'),'utf8')),bundledTargets=buildInfo.resources?.targets||[];
  assert.deepEqual(buildInfo.packaging,{format:2,compression:'Brotli',integrity:'SHA-256',encryption:false,signature:false,javascript:'minified',wasm:'exact-compiled',sourceMaps:false});
  assert.equal(buildInfo.protection,undefined);
  if(bundledTargets.length){
    const standalone=join(sandbox,'standalone');await mkdir(standalone);
    await copyFile(join(before,filename),join(standalone,filename));await chmod(standalone+'/'+filename,0o755);
    const bundledPort=await freePort(),bundled=await start(standalone,bundledPort);
    const bundledStatus=await(await get(bundled.base,'/api/status')).json();
    for(const target of bundledTargets){
      const entry=bundledStatus.versions.find(v=>v.version===target);
      assert.equal(entry?.available,true,`Bundled resource target ${target} must activate without external resource folders`);
      const project=await tool(bundled.client,'project_create',{name:`Bundled ${target}`,version:target});
      const stone=await tool(bundled.client,'resource_block',{projectId:project.projectId,name:'minecraft:stone'});
      assert.equal(stone.available,true);assert.equal(Object.keys(stone.faces||{}).length,6,`Bundled ${target} stone must resolve six faces`);
      assert((await(await get(bundled.base,stone.faces.up)).arrayBuffer()).byteLength>0);
    }
    await stop();
    const standaloneWritten=await files(join(standalone,'.dynamicx'));
    assert(!standaloneWritten.some(path=>/\.(wasm|[cm]?js|html|node|exe)$/i.test(path)),'Bundled resource extraction must not extract runtime code');
  }
  await createSyntheticTestRoot(before);

  const port=await freePort();let {client,base}=await start(before,port);
  const status=await(await get(base,'/api/status')).json();
  assert.equal(status.name,'dynamicx');assert.equal(status.version,version);assert.equal(status.embedded,true);assert.equal(status.data,join(before,'.dynamicx'));
  const tools=(await client.listTools()).tools,toolNames=new Set(tools.map(tool=>tool.name));
  assert.equal(toolNames.size,tools.length,'MCP tool names must be unique');
  assert(tools.every(tool=>tool.inputSchema.type==='object'),'MCP tools must expose object schemas');
  for(const name of ['project_create','project_stats','project_validate','shape_box','block_set','nbt_container','export_structure','export_world','asset_library','reference_image','resource_block','dry_run','dry_run_inspect','dry_run_cancel'])assert(toolNames.has(name),`Missing MCP tool: ${name}`);
  assert.equal(tools.find(tool=>tool.name==='dry_run').inputSchema.properties.requirePlugin?.type,'boolean');

  assert((await client.readResource({uri:'dynamicx://guide'})).contents.length>0);
  const html=await(await get(base,'/')).text();assert.match(html,/<title>DynamicX/);
  for(const path of ['/favicon.svg','/dynamicx.svg',...Array.from(html.matchAll(/(?:src|href)="(\/assets\/[^\"]+)"/g),match=>match[1])])assert((await(await get(base,path)).arrayBuffer()).byteLength>0);
  assert.equal((await fetch(base+'/assets/missing.js')).status,404);

  const created=await tool(client,'project_create',{name:'Portable 验收'}),projectId=created.projectId;
  assert.equal(created.version,'1.26.62.1');
  await tool(client,'shape_box',{projectId,from:[0,0,0],to:[3,3,3],hollow:true,block:{name:'minecraft:stone'}});
  await tool(client,'block_set',{projectId,pos:[5,0,0],block:{name:'minecraft:chest',states:{facing_direction:2}}});
  await tool(client,'nbt_container',{projectId,pos:[5,0,0],items:[{slot:0,name:'minecraft:diamond',count:4}]});
  assert.equal((await tool(client,'project_stats',{projectId})).blockCount,57);
  const structure=await tool(client,'export_structure',{projectId});
  assert.equal((await readFile(structure.path))[0],10);assert.equal((await(await get(base,structure.downloadUrl)).arrayBuffer()).byteLength,structure.bytes);
  const world=await tool(client,'export_world',{projectId}),archive=unzipSync(await readFile(world.path));
  assert(archive['db/CURRENT']);assert(archive['db/000002.log']);assert(archive['level.dat']);assert(archive['dynamicx/project.json']);
  assert.equal((await tool(client,'project_validate',{projectId})).valid,true);
  const asset=(await tool(client,'asset_library',{action:'save',scope:'global',projectId,name:'Portable module',from:[0,0,0],to:[0,3,3]})).asset;
  const reference=(await tool(client,'reference_image',{action:'add',projectId,name:'Synthetic test reference',path:join(before,'MinecraftBE-Resources/resource_packs/vanilla/textures/blocks/stone.png')})).reference;
  const old=await tool(client,'project_create',{name:'Portable 1.20',version:'1.20.12.01'});
  await tool(client,'block_set',{projectId:old.projectId,pos:[0,0,0],block:{name:'minecraft:cherry_planks'}});
  assert.equal(old.versionInfo.resourceMode,'shared');
  const registry=await readFile(join(before,'.dynamicx/resources.json'),'utf8');
  assert(!registry.includes(before));assert.equal(JSON.parse(registry).length,1);
  await stop();

  await renamePortableDirectory(before,after);
  ({client,base}=await start(after,port));
  const moved=await(await get(base,'/api/status')).json();assert.equal(moved.data,join(after,'.dynamicx'));
  assert.equal((await tool(client,'project_stats',{projectId})).blockCount,57);
  const project=await(await get(base,'/api/projects/'+projectId)).json();assert(project.blocks.find(block=>block.name==='minecraft:chest').nbt.Items);
  assert((await(await get(base,'/api/assets?scope=global')).json()).assets.some(value=>value.id===asset.id));
  assert((await(await get(base,'/api/references/'+projectId)).json()).references.some(value=>value.id===reference.id));
  const definition=await tool(client,'resource_block',{projectId:old.projectId,name:'minecraft:cherry_planks'});
  assert.equal(definition.available,true);assert(definition.source.startsWith(after));
  assert.deepEqual(Buffer.from(await(await get(base,definition.faces.up)).arrayBuffer()),await readFile(join(after,'MinecraftBE-Resources/resource_packs/vanilla_1.20.0/textures/blocks/cherry_planks.png')));
  await tool(client,'block_set',{projectId,pos:[6,0,0],block:{name:'minecraft:stone'}});
  assert.equal((await tool(client,'project_stats',{projectId})).blockCount,58);
  assert.equal((await tool(client,'export_world',{projectId})).chunkCount,1);
  await stop();
  assert.deepEqual(await readdir(cwd),[],'Changing CWD must not relocate application data');
  const written=await files(join(after,'.dynamicx'));
  assert(written.length>0);assert(!written.some(path=>/\.(wasm|[cm]?js|html|node|exe)$/i.test(path)),'Embedded runtime, engine and UI must not be extracted');
  console.log(JSON.stringify({passed:true,platform:process.platform,arch:process.arch,version,toolCount:tools.length,checks:['single executable','embedded UI and logo','MCP tools including dry_run_cancel','Rust Wasm edits and NBT','structure and LevelDB world export','executable-relative data','whole-directory move','shared version resources','persistent assets and references','no runtime extraction','complete embedded license notices','rejected payload tampering','standard NODE_OPTIONS diagnostics supported',...(bundledTargets.length?['embedded resource bundle cold start'] : [])],resources:bundledTargets.length?{syntheticFixtures:true,bundledTargets}:'synthetic test fixtures only'},null,2));
}catch(error){console.error(logs);console.error(error);process.exitCode=1;}
finally{await stop();await rm(sandbox,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
