import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { Worker } from 'node:worker_threads';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { Engine } from '../apps/server/src/engine.js';
import type { Project } from '../apps/server/src/types.js';
import { nativeEngine, repositoryRoot, testTarget } from './support/environment.js';

type Instance = {
  transport: { kind: 'native'; child: ChildProcessWithoutNullStreams } | { kind: 'wasm'; worker: Worker };
  pending: Map<string, unknown>;
  cachedProject?: Project;
};
const active = (engine: Engine) => (engine as unknown as { instance: Instance }).instance;
const project = (id = 'cache-a'): Project => ({
  id, name: 'cache fixture', version: '1.26.60.6', createdAt: '', updatedAt: 'revision-1',
  blocks: [], entities: [], metadata: { padding: 'x'.repeat(64 * 1024) },
});
async function fixture(t: TestContext, mode: 'native' | 'wasm') {
  const previous = { wasm: process.env.DYNAMICX_ENGINE_WASM, native: process.env.DYNAMICX_ENGINE };
  process.env.DYNAMICX_ENGINE = nativeEngine;
  if (mode === 'wasm') process.env.DYNAMICX_ENGINE_WASM = join(testTarget, 'wasm32-unknown-unknown/release/dynamicx_engine.wasm');
  else delete process.env.DYNAMICX_ENGINE_WASM;
  const engine = new Engine(repositoryRoot);
  t.after(() => {
    t.mock.restoreAll(); engine.close();
    if (previous.wasm === undefined) delete process.env.DYNAMICX_ENGINE_WASM;
    else process.env.DYNAMICX_ENGINE_WASM = previous.wasm;
    if (previous.native === undefined) delete process.env.DYNAMICX_ENGINE;
    else process.env.DYNAMICX_ENGINE = previous.native;
  });
  await engine.call('ping');
  return engine;
}
function capture(t: TestContext, engine: Engine): string[] {
  const payloads: string[] = [];
  const transport = active(engine).transport;
  if (transport.kind === 'native') {
    const stream = transport.child.stdin;
    const write = stream.write.bind(stream);
    t.mock.method(stream, 'write', function(chunk: any, ...args: any[]) {
      payloads.push(String(chunk)); return (write as any)(chunk, ...args);
    });
  } else {
    const worker = transport.worker;
    const post = worker.postMessage.bind(worker);
    t.mock.method(worker, 'postMessage', function(message: any) {
      payloads.push(message.payload); return post(message);
    });
  }
  return payloads;
}
const last = (payloads: string[]) => JSON.parse(payloads.at(-1)!);

for (const mode of ['native', 'wasm'] as const) {
  test(`${mode} project cache sends small references, preserves mutation output, and rebinds saved revisions`, {timeout:15000}, async t => {
    const engine = await fixture(t, mode), payloads = capture(t, engine);
    let p = project();
    const first = await engine.call('project_stats', p);
    assert.equal(first.cache, undefined, 'internal acknowledgement must not leak to the Service');
    assert.deepEqual(last(payloads).project, p);
    const fullBytes = Buffer.byteLength(payloads.at(-1)!);
    await engine.call('project_stats', structuredClone(p));
    assert.deepEqual(last(payloads).projectRef, {id:p.id,updatedAt:p.updatedAt});
    assert.equal(last(payloads).project, undefined);
    assert(Buffer.byteLength(payloads.at(-1)!) < fullBytes / 50);
    const result = await engine.call('block_set', p, {pos:[0,64,0],block:{name:'minecraft:stone'}});
    assert(last(payloads).projectRef);
    p = result.project!;
    assert.equal(p.blocks.length, 1);
    // ProjectStore advances updatedAt after accepting the engine mutation.
    const engineRevision = p.updatedAt;
    p.updatedAt = 'revision-2';
    assert.equal((await engine.call('project_stats', p)).result.blockCount, 1);
    assert.equal(last(payloads).project, undefined);
    assert.equal(last(payloads).projectRef.updatedAt, engineRevision);
    assert.equal(last(payloads).projectUpdatedAt, 'revision-2');
    await engine.call('project_validate', structuredClone(p));
    assert.equal(last(payloads).projectRef.updatedAt, 'revision-2');
  });

  test(`${mode} same-revision direct changes and changed returned NBT force a full project resync`, {timeout:15000}, async t => {
    const engine = await fixture(t, mode), payloads = capture(t, engine);
    const p = project();
    await engine.call('project_stats', p);
    p.blocks.push({pos:[0,64,0],name:'minecraft:stone',states:{}});
    assert.equal((await engine.call('project_stats', p)).result.blockCount, 1);
    assert(last(payloads).project, 'unchanged revision must not hide changed content');
    const result = await engine.call('block_set', p, {pos:[0,64,0],block:{name:'minecraft:chest',nbt:{note:{type:'string',value:'before'}}}});
    assert(last(payloads).projectRef);
    result.project!.blocks[0].nbt!.note.value = 'after';
    const nbt = await engine.call('nbt_get', result.project, {pos:[0,64,0]});
    assert.equal(nbt.result.nbt.note.value, 'after');
    assert(last(payloads).project, 'returned projects must not alias the private cache');
  });

  test(`${mode} concurrent project calls remain snapshot-isolated and only the latest response seeds the cache`, {timeout:15000}, async t => {
    const engine = await fixture(t, mode), payloads = capture(t, engine);
    const a = project(), b = project('cache-b');
    b.blocks.push({pos:[1,64,0],name:'minecraft:stone',states:{}});
    await engine.call('project_stats', a);
    const answers = await Promise.all([engine.call('project_stats', a),engine.call('project_stats', b)]);
    assert.deepEqual(answers.map(x=>x.result.blockCount), [0,1]);
    assert(last(payloads).project);
    await engine.call('project_stats', b);
    assert.equal(last(payloads).projectRef.id, b.id);
    assert.equal((await engine.call('project_stats', a)).result.blockCount,0);
    assert.equal(last(payloads).project.id, a.id);
  });

  test(`${mode} failed mutations discard cached partial changes and force full resync`, {timeout:15000}, async t => {
    const engine = await fixture(t, mode), payloads = capture(t, engine);
    const p = project();
    await engine.call('project_stats', p);
    await assert.rejects(engine.call('project_batch',p,{operations:[
      {op:'block_set',args:{pos:[0,64,0],block:{name:'minecraft:stone'}}},
      {op:'block_set',args:{pos:[0,2048,0],block:{name:'minecraft:stone'}}},
    ]}),/-2048\.\.2047/);
    assert(last(payloads).projectRef);
    assert.equal(active(engine).cachedProject, undefined);
    assert.equal((await engine.call('project_stats',p)).result.blockCount,0);
    assert(last(payloads).project);
    await engine.call('project_stats',p);
    assert(last(payloads).projectRef);
  });

  test(`${mode} transport replacement and timeouts cannot reuse an old project cache`, {timeout:15000}, async t => {
    const engine = await fixture(t, mode);
    const p = project();
    await engine.call('project_stats',p);
    const previous = active(engine);
    t.mock.timers.enable({apis:['setTimeout']});
    const pending = engine.call('project_stats',p);
    const failure = assert.rejects(pending,/timed out/);
    t.mock.timers.tick(120000);
    await failure;
    t.mock.timers.reset();
    assert.equal(previous.cachedProject, undefined);
    await engine.call('ping');
    assert.notEqual(active(engine),previous);
    const payloads = capture(t,engine);
    assert.equal((await engine.call('project_stats',p)).result.blockCount,0);
    assert(last(payloads).project);
    engine.close();
    assert.equal((await engine.call('project_stats',p)).result.blockCount,0);
  });
}
