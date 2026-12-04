import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Resources } from '../apps/server/src/resources.js';
import { applicationRoot, mcpConfiguration, runtimeOptions } from '../apps/server/src/runtime.js';
import { storePath, restorePath } from '../apps/server/src/portable-path.js';

delete process.env.DYNAMICX_RESOURCES;

test('portable paths anchor to the executable/app directory rather than profile or cwd',()=>{
  const options=runtimeOptions([],{});assert.equal(options.data,join(applicationRoot(),'.dynamicx'));
  const explicit=runtimeOptions(['--data-dir','workspace','--resources','packs','--port','4321'],{});
  assert.equal(explicit.data,resolve(applicationRoot(),'workspace'));assert.equal(explicit.resources,resolve(applicationRoot(),'packs'));assert.equal(explicit.port,4321);
  const config=mcpConfiguration(explicit).mcpServers.dynamicx;
  assert.deepEqual(config.args.slice(-6),['--port','4321','--data-dir',explicit.data,'--resources',explicit.resources]);
  assert.throws(()=>runtimeOptions(['--port','12'],{}));assert.throws(()=>runtimeOptions(['--data-dir'],{}));
  const app=resolve('portable-root'),data=join(app,'.dynamicx'),file=join(data,'resources/source/stone.png');
  assert.deepEqual(storePath(file,app,data),{base:'data',path:'resources/source/stone.png'});
  assert.equal(restorePath(storePath(file,app,data),resolve('moved'),resolve('moved/.dynamicx')),resolve('moved/.dynamicx/resources/source/stone.png'));
  assert.throws(()=>restorePath({base:'data',path:'../secrets'},app,data));
  for(const path of ['D:elsewhere','C:..\\outside','C:../outside','\\rooted','\\\\server\\share','folder\\file'])assert.throws(()=>restorePath({base:'data',path},app,data));
});

test('official registrations and shared resources survive moving the portable directory',async()=>{
  const sandbox=await mkdtemp(join(tmpdir(),'dynamicx-move-')),before=join(sandbox,'before'),after=join(sandbox,'after');
  try{
    const source=join(before,'MinecraftBE-Resources/resource_packs'),base=join(source,'vanilla');
    await mkdir(join(base,'textures/blocks'),{recursive:true});await mkdir(join(source,'vanilla_1.21.0'),{recursive:true});
    await writeFile(join(base,'manifest.json'),JSON.stringify({header:{min_engine_version:[1,13,0]}}));
    await writeFile(join(base,'blocks.json'),JSON.stringify({stone:{textures:'stone'}}));
    await writeFile(join(base,'textures/terrain_texture.json'),JSON.stringify({texture_data:{stone:{textures:'textures/blocks/stone'}}}));
    const png=Buffer.from([137,80,78,71]);await writeFile(join(base,'textures/blocks/stone.png'),png);
    const first=new Resources(before,join(before,'.dynamicx'));await first.init();
    const stored=JSON.parse(await readFile(join(before,'.dynamicx/resources.json'),'utf8'));
    assert.equal(stored[0].path.base,'app');assert(!JSON.stringify(stored).includes(before));
    await rename(before,after);
    const moved=new Resources(after,join(after,'.dynamicx'));await moved.init();
    assert.equal(moved.versions().find(v=>v.version==='1.20.12.01')!.available,true);
    assert.deepEqual(await moved.texture('1.26.0.2','vanilla/textures/blocks/stone.png'),png);
    assert.equal((await moved.definition('1.20.12.01','minecraft:stone')).source,join(after,'MinecraftBE-Resources/resource_packs'));
  }finally{await rm(sandbox,{recursive:true,force:true});}
});
