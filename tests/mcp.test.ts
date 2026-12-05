import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtemp,rm,readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repositoryRoot, resourceDirectory, resourceFile, nativeEngine } from './support/environment.js';

test('real MCP stdio handshake lists 57 tools and edits a persistent project',{timeout:120000},async()=>{
  const data=await mkdtemp(join(tmpdir(),'dynamicx-'));
  const client=new Client({name:'dynamicx-integration-test',version:'1.0'});
  const env=Object.fromEntries(Object.entries({...process.env,DYNAMICX_DATA:data,DYNAMICX_PORT:'19474',DYNAMICX_ENGINE:nativeEngine,DYNAMICX_RESOURCES:resourceDirectory,DYNAMICX_JAVA_RESOURCES:join(data,'no-java-autodiscovery'),DYNAMICX_ENGINE_WASM:undefined}).filter((x):x is [string,string]=>typeof x[1]==='string'));
  const transport=new StdioClientTransport({command:process.execPath,args:['--import','tsx',join(repositoryRoot,'apps/server/src/index.ts'),'--stdio'],cwd:repositoryRoot,env,stderr:'pipe'});
  let logs='';transport.stderr?.on('data',b=>logs+=b.toString());
  try{
    await client.connect(transport);const list=await client.listTools();assert.equal(list.tools.length,57);assert(list.tools.every(t=>t.inputSchema.type==='object'));
    assert(list.tools.every(t=>!/[\u4e00-\u9fff]/.test(t.description||'')));
    assert.equal(list.tools.find(t=>t.name==='block_set')!.annotations!.destructiveHint,true);
    assert.equal(list.tools.find(t=>t.name==='resource_search')!.annotations!.readOnlyHint,true);
    const createTool=list.tools.find(t=>t.name==='project_create')!;
    assert(!createTool.inputSchema.required?.includes('version'));assert.match(createTool.description!,/latest supported Bedrock/);
    assert.match(client.getInstructions()!,/Unless the user explicitly requests another target/);
    for(const version of ['1.21.1','1.20.1']){const java=await client.callTool({name:'project_create',arguments:{name:'Java MCP',version}});assert(!java.isError);const result=(java.structuredContent as any).result;assert.equal(result.edition,'java');assert.equal(result.loader,version==='1.21.1'?'neoforge':'forge');}
    const strict=await client.callTool({name:'project_create',arguments:{name:'bad',invented:true}});assert.equal(strict.isError,true);
    const created=await client.callTool({name:'project_create',arguments:{name:'MCP真实测试'}});assert(!created.isError,JSON.stringify(created));
    const createdData=created.structuredContent as any,projectId=createdData.result.projectId;assert(projectId);
    assert.equal(createdData.result.version,'1.26.62.1');assert.equal(createdData.result.versionInfo.recommended,true);
    const old=await client.callTool({name:'project_create',arguments:{name:'MCP指定旧版',version:'1.20.12.01'}});assert(!old.isError);
    const oldData=(old.structuredContent as any).result,oldId=oldData.projectId;
    assert.equal(oldData.version,'1.20.12.01');assert.equal(oldData.versionInfo.available,true);assert.equal(oldData.versionInfo.resourceVersion,'1.26.62.1');assert.equal(oldData.versionInfo.resourceMode,'shared');
    const oldSearch=await client.callTool({name:'resource_search',arguments:{projectId:oldId,q:'cherry_planks'}});assert(!oldSearch.isError,JSON.stringify(oldSearch));
    assert.equal((oldSearch.structuredContent as any).result.version,'1.20.12.01');assert((oldSearch.structuredContent as any).result.blocks.some((b:any)=>b.name==='minecraft:cherry_planks'));
    const oldEdit=await client.callTool({name:'block_batch',arguments:{projectId:oldId,blocks:[{pos:[0,0,0],name:'minecraft:stone'},{pos:[1,0,0],name:'minecraft:cherry_planks'}]}});assert(!oldEdit.isError,JSON.stringify(oldEdit));
    const oldPreview=await client.callTool({name:'project_preview',arguments:{projectId:oldId}});assert(!oldPreview.isError,JSON.stringify(oldPreview));assert.deepEqual((oldPreview.structuredContent as any).result.missing,[]);
    const modernDenied=await client.callTool({name:'block_set',arguments:{projectId:oldId,pos:[2,0,0],block:{name:'minecraft:copper_bulb'}}});assert.equal(modernDenied.isError,true);
    const oldStats=await client.callTool({name:'project_stats',arguments:{projectId:oldId}});assert.equal((oldStats.structuredContent as any).result.blockCount,2);
    const oldExport=await client.callTool({name:'export_structure',arguments:{projectId:oldId}});assert(!oldExport.isError,JSON.stringify(oldExport));
    assert.deepEqual(JSON.parse(await readFile(join(data,'resources.json'),'utf8')).map((entry:any)=>entry.version),['1.26.62.1']);
    const edit=await client.callTool({name:'shape_box',arguments:{projectId,from:[0,0,0],to:[4,4,4],hollow:true,block:{name:'minecraft:stone'}}});assert(!edit.isError,JSON.stringify(edit));
    const stats=await client.callTool({name:'project_stats',arguments:{projectId}});assert.equal((stats.structuredContent as any).result.blockCount,98);
    const denied=await client.callTool({name:'entity_add',arguments:{projectId,entity:{id:'test',identifier:'minecraft:pig',pos:[1,1,1]}}});assert(!denied.isError);assert((denied.structuredContent as any).entityWarning);
    const resource=await client.readResource({uri:'dynamicx://guide'});assert(resource.contents.length>0);assert(!/[\u4e00-\u9fff]/.test(String((resource.contents[0] as any).text)));assert.match(String((resource.contents[0] as any).text),/NeoForge/);
    const referencePath=resourceFile('vanilla/textures/blocks/stone.png');
    const added=await client.callTool({name:'reference_image',arguments:{projectId,action:'add',path:referencePath,name:'参考图读取测试'}});
    assert(!added.isError,JSON.stringify(added));const referenceId=(added.structuredContent as any).result.reference.id;
    const image=await client.callTool({name:'reference_image',arguments:{projectId,action:'read',id:referenceId}});
    const content=(image.content as {type:string;data?:string;mimeType?:string}[]).find(c=>c.type==='image');
    assert.equal(content?.mimeType,'image/png');assert.deepEqual(Buffer.from(content!.data!,'base64'),await readFile(referencePath));
    const status=await (await fetch('http://127.0.0.1:19474/api/projects/'+projectId)).json() as any;assert.equal(status.blocks.length,98);
  }finally{await client.close();await transport.close();await rm(data,{recursive:true,force:true});}
});
