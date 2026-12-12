#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSyntheticTestRoot } from '../tests/support/synthetic-resources.mjs';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const flags=new Set(process.argv.slice(2));
if([...flags].some(flag=>flag!=='--local'))throw new Error('Usage: node scripts/run-tests.mjs [--local]');
const env={...process.env,CARGO_TARGET_DIR:resolve(root,process.env.CARGO_TARGET_DIR||'target')};
// Tests opt into their own fixture transports. Never inherit runtime paths,
// credentials, Java executables, user data or ports (including future variants).
for(const key of Object.keys(env))if(/^DYNAMICX_(?:REHEARSAL|JAVA|BDS|RUNTIME|SERVER|ENGINE|DATA|PORT|RESOURCES|RES_ROOT|PROXY)(?:_|$)/i.test(key))delete env[key];
let generatedRoot;
async function run(command,args){await new Promise((ok,bad)=>{const child=spawn(command,args,{cwd:root,env,stdio:'inherit'});const timer=setTimeout(()=>{child.kill();bad(new Error(`${command} exceeded the 15-minute test-stage budget`));},15*60_000);child.on('error',error=>{clearTimeout(timer);bad(error);});child.on('exit',(code,signal)=>{clearTimeout(timer);code===0?ok():bad(new Error(`${command} failed (${signal||code})`));});});}
try{
  if(env.DYNAMICX_TEST_ROOT)env.DYNAMICX_TEST_ROOT=resolve(env.DYNAMICX_TEST_ROOT);
  else if(!flags.has('--local')){
    generatedRoot=await mkdtemp(join(tmpdir(),'dynamicx-ci-fixture-'));
    env.DYNAMICX_TEST_ROOT=await createSyntheticTestRoot(generatedRoot);
    process.stdout.write('CI uses synthetic format fixtures only; no Minecraft APK or Mojang artwork is loaded.\n');
  }
  if(env.DYNAMICX_TEST_ROOT)await access(join(env.DYNAMICX_TEST_ROOT,'MinecraftBE-Resources','resource_packs','vanilla','blocks.json'));
  await run('cargo',['test','--locked','--workspace']);
  await run('cargo',['build','--locked','-p','dynamicx-engine']);
  await run(process.execPath,[join(root,'scripts','build-wasm.mjs')]);
  const files=(await readdir(join(root,'tests'))).filter(file=>/\.test\.(ts|mjs)$/.test(file)).sort().map(file=>join(root,'tests',file));
  if(!files.length)throw new Error('No TypeScript test files found.');
  process.stdout.write(`Running ${files.length} JavaScript / TypeScript test files with explicit paths.\n`);
  await run(process.execPath,['--import','tsx','--test','--test-timeout=120000',...files]);
}catch(error){process.stderr.write(`Tests failed: ${error.stack||error}\n`);process.exitCode=1;}
finally{if(generatedRoot)await rm(generatedRoot,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
