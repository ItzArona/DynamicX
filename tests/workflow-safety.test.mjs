import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {execFile,spawnSync} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url)),run=promisify(execFile);

test('tag archives and publication depend on the same full locked CI check at the tagged commit',async()=>{
  const [build,ci]=await Promise.all(['build','ci'].map(name=>readFile(new URL(`../.github/workflows/${name}.yml`,import.meta.url),'utf8')));
  assert.match(ci,/^  workflow_call:/m);
  const check=build.match(/^  check:[\s\S]*?(?=^  \w+:)/m)?.[0];assert(check);
  assert.match(check,/uses: \.\/\.github\/workflows\/ci\.yml/);
  const binary=build.match(/^  build:[\s\S]*?(?=^  release:)/m)?.[0];assert(binary);assert.match(binary,/needs: check/);
  const release=build.slice(build.indexOf('\n  release:'));assert.match(release,/needs: \[check, build\]/);
  for(const command of ['npm ci','cargo fmt --all --check','cargo clippy --locked --workspace --all-targets -- -D warnings','cargo test --locked --workspace','npm run typecheck','npm run test:ci'])assert(ci.includes('run: '+command),command);
  assert.match(build,/assert\.deepEqual\(info\.packaging,/);assert.match(build,/wasm: 'exact-compiled'/);assert.match(build,/assert\.equal\(info\.protection, undefined\)/);
  assert.match(ci,/group: ci-/);assert.match(build,/group: build-/);
  let checked=0;
  for(const [,body] of build.matchAll(/node --input-type=module <<'JS'\r?\n([\s\S]*?)^\s+JS$/gm)){
    const result=spawnSync(process.execPath,['--input-type=module','--check'],{input:body,encoding:'utf8',timeout:10_000});
    assert.equal(result.status,0,result.stderr);checked++;
  }
  assert.equal(checked,3);
});

test('the real CI launcher removes ambient runtime configuration before every child and uses locked bounded tests',{timeout:15_000},async()=>{
  // Intercept only command creation in a fresh child: run the actual launcher,
  // fixture setup and cleanup, but do not launch Cargo, tests or a user server.
  const harness=`
    import childProcess from 'node:child_process';
    import {EventEmitter} from 'node:events';
    import {syncBuiltinESMExports} from 'node:module';
    const calls=[];
    childProcess.spawn=(command,args,options)=>{
      calls.push({command,args,env:options.env});
      const child=new EventEmitter();child.kill=()=>true;
      queueMicrotask(()=>child.emit('exit',0,null));return child;
    };
    syncBuiltinESMExports();await import('./scripts/run-tests.mjs');
    console.log('LAUNCH_CALLS='+JSON.stringify(calls));
  `;
  const keys=['DYNAMICX_REHEARSAL_ROOT','DYNAMICX_REHEARSAL_IPC_TOKEN','DYNAMICX_REHEARSAL_ENABLE','DYNAMICX_JAVA','DYNAMICX_JAVA_SERVER','DYNAMICX_JAVA_RESOURCES','DYNAMICX_BDS_ROOT','DYNAMICX_RUNTIME_PATH','DYNAMICX_SERVER_ROOT','DYNAMICX_ENGINE','DYNAMICX_ENGINE_WASM','DYNAMICX_DATA','DYNAMICX_PORT','DYNAMICX_RESOURCES','DYNAMICX_RES_ROOT','DYNAMICX_PROXY_URL'];
  const env={...process.env,...Object.fromEntries(keys.map(key=>[key,'ambient-must-not-reach-child']))};delete env.DYNAMICX_TEST_ROOT;
  const {stdout}=await run(process.execPath,['--input-type=module','--eval',harness],{cwd:root,env,timeout:12_000,maxBuffer:8*1024*1024});
  const line=stdout.split(/\r?\n/).find(line=>line.startsWith('LAUNCH_CALLS='));assert(line,stdout);
  const calls=JSON.parse(line.slice('LAUNCH_CALLS='.length));assert.equal(calls.length,4);
  for(const call of calls)for(const key of keys)assert.equal(call.env[key],undefined,key);
  assert.deepEqual(calls[0].args,['test','--locked','--workspace']);assert.deepEqual(calls[1].args,['build','--locked','-p','dynamicx-engine']);
  assert(calls[3].args.includes('--test-timeout=120000'));assert(calls[3].args.some(arg=>arg.endsWith('engine-limits.test.ts')));
});
