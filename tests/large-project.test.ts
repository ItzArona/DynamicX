import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ProjectActivity } from '../apps/server/src/activity.js';
import { projectStats, queryBlocks, compactResponse } from '../apps/server/src/project-query.js';
import { compactCount } from '../apps/web/src/project-badges.js';
import { Service } from '../apps/server/src/service.js';
import type { Project } from '../apps/server/src/types.js';
import { testRoot, useNativeTestEngine } from './support/environment.js';
useNativeTestEngine();
import { createSyntheticTestRoot } from './support/synthetic-resources.mjs';

test('project activity distinguishes requests, idle sessions, disconnects and stale leases', () => {
  let now = 0; const events: string[] = [], a = new ProjectActivity((id, status) => events.push(id + ':' + status), () => now);
  const first = randomUUID(), second = randomUUID();
  assert.equal(a.status('p'), 'INACTIVE'); a.heartbeat(first); assert.equal(a.status('p'), 'INACTIVE');
  a.touch(first, 'p'); assert.equal(a.status('p'), 'WORKING'); now = 14999; assert.equal(a.status('p'), 'WORKING');
  now = 15000; a.sweep(); assert.equal(a.status('p'), 'IDLE'); a.heartbeat(first); assert.equal(a.status('p'), 'IDLE');
  a.touch(second, 'p'); a.disconnect(first); assert.equal(a.status('p'), 'WORKING');
  assert.equal(a.status('other'), 'INACTIVE'); now += 45000; a.sweep(); assert.equal(a.status('p'), 'INACTIVE');
  assert.deepEqual(events, ['p:WORKING', 'p:IDLE', 'p:WORKING', 'p:INACTIVE']);
});

test('count badges round half up with one decimal and promote units', () => {
  for (const [n, expected] of [[0,'0'],[999,'999'],[1000,'1K'],[1050,'1.1K'],[1149,'1.1K'],[1150,'1.2K'],[999949,'999.9K'],[999950,'1M'],[1000000,'1M'],[1100000000,'1.1B']] as const) assert.equal(compactCount(n), expected);
});

test('large queries stay bounded and revision-aware without engine snapshots', () => {
  const p: Project = { id: randomUUID(), name:'Large', version:'1.26.0.2', createdAt:'x', updatedAt:'revision', entities:[], metadata:{}, blocks:Array.from({length:100000},(_,i)=>({name:'minecraft:stone',states:{},pos:[i%1000,Math.floor(i/1000),0]})) };
  const args = { offset:0, limit:200, includeNbt:false };
  const page = queryBlocks(p,args); assert.equal(page.total,100000); assert.equal(page.blocks.length,200); assert.equal(page.nextOffset,200);
  assert(Buffer.byteLength(JSON.stringify(page)) < 20000);
  assert.equal(queryBlocks(p,{...args,from:[5,3,0],to:[0,0,0]}).total,24);
  assert.throws(()=>queryBlocks(p,{...args,expectedUpdatedAt:'old'}),/changed/);
  assert.throws(()=>queryBlocks(p,{...args,from:[0,0,0]}),/both/);
  assert.equal(projectStats(p).blockCount,100000);
  assert(Buffer.byteLength(JSON.stringify(compactResponse('block_fill',{project:p,result:{changed:100000}}))) < 400);
});

test('geometry batches commit once, undo once, reject stale revisions and roll back failures', async () => {
  const data=await mkdtemp(join(tmpdir(),'dynamicx-large-')),root=await createSyntheticTestRoot(join(data,'fixture')),s=new Service(root,data,19481);
  try {
    await s.init();const p=(await s.call('project_create',{name:'Batch'})).project,projectId=p.id;
    const fill={op:'block_fill',args:{from:[0,0,0],to:[19,19,19],block:{name:'minecraft:stone'}}};
    const result=await s.callMcp(randomUUID(),'project_batch',{projectId,expectedUpdatedAt:p.updatedAt,operations:[fill,{op:'region_copy',args:{from:[0,0,0],to:[19,19,19],offset:[20,0,0]}}]});
    assert.equal(result.project.blockCount,16000);assert.equal(result.project.blocks,undefined);
    assert.equal((await s.projects())[0].constructionStatus,'WORKING');
    await assert.rejects(s.call('project_batch',{projectId,expectedUpdatedAt:p.updatedAt,operations:[fill]}),/changed/);
    const page=(await s.call('block_query',{projectId,limit:20})).result;assert.equal(page.total,16000);assert.equal(page.blocks.length,20);
    await s.call('project_undo',{projectId});assert.equal((await s.call('project_stats',{projectId})).result.blockCount,0);
    await assert.rejects(s.call('project_batch',{projectId,operations:[fill,{op:'region_copy',args:{from:[0,0,0],to:[19,19,19],offset:[30000000,0,0]}}]}));
    assert.equal((await s.call('project_stats',{projectId})).result.blockCount,0);
  } finally {s.close();await rm(data,{recursive:true,force:true});}
});
