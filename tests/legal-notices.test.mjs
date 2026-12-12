import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { archiveInvocation, generateLegalNotices, rustSourceArchive } from '../scripts/legal-notices.mjs';

test('Windows rust-src fallback uses the official gzip archive for the exact release or nightly date',()=>{
  const stable={release:'1.100.1',date:'2026-11-25'};
  assert.deepEqual(rustSourceArchive(stable,'win32'),{component:'rust-src-1.100.1',filename:'rust-src-1.100.1.tar.gz',url:'https://static.rust-lang.org/dist/rust-src-1.100.1.tar.gz',cacheKey:'rust-src-1.100.1'});
  assert.equal(rustSourceArchive(stable,'linux').filename,'rust-src-1.100.1.tar.xz');
  assert.equal(rustSourceArchive(stable,'darwin').filename,'rust-src-1.100.1.tar.xz');
  assert.equal(rustSourceArchive({release:'1.101.0-nightly',date:'2026-12-01'},'win32').url,'https://static.rust-lang.org/dist/2026-12-01/rust-src-nightly.tar.gz');
});

test('nightly and beta Rust source caches are isolated by toolchain date',()=>{
  for(const channel of ['nightly','beta']){
    const first=rustSourceArchive({release:`1.101.0-${channel}`,date:'2026-12-01'},'win32');
    const second=rustSourceArchive({release:`1.101.0-${channel}`,date:'2026-12-02'},'win32');
    assert.equal(first.filename,second.filename);
    assert.notEqual(first.cacheKey,second.cacheKey);
    assert.equal(first.cacheKey,`rust-src-${channel}-2026-12-01`);
    assert.equal(second.cacheKey,`rust-src-${channel}-2026-12-02`);
    assert.notEqual(first.url,second.url);
  }
  for(const version of [{release:'1.101.0-nightly'},{release:'1.101.0-beta',date:'../other'},{release:'custom',date:'2026-12-01'}])assert.throws(()=>rustSourceArchive(version),/No official rust-src URL/);
});

test('Windows archives use system tar without drive-qualified command arguments',()=>{
  const archive='D:\\a\\project with spaces\\target\\rust-src-1.100.1.tar.gz';
  const command=archiveInvocation(archive,'win32',{SystemRoot:'C:\\Windows'});
  assert.equal(command.command,'C:\\Windows\\System32\\tar.exe');
  assert.equal(command.cwd,'D:\\a\\project with spaces\\target');
  assert.deepEqual(command.listArgs,['-tf','rust-src-1.100.1.tar.gz']);
  assert.deepEqual(command.extractArgs,['-xf','rust-src-1.100.1.tar.gz','-C','.']);
});

test('license archives list and extract from paths containing spaces and host-like punctuation',async t=>{
  const directory=await mkdtemp(join(tmpdir(),process.platform==='win32'?'dynamicx legal ':'dynamicx:legal '));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  await mkdir(join(directory,'input/component'),{recursive:true});
  const original='Complete original copyright and license fixture.\n';
  await writeFile(join(directory,'input/component/LICENSE'),original);
  const command=archiveInvocation(join(directory,'source.tar.gz'));
  childProcess.execFileSync(command.command,['-czf','source.tar.gz','-C','input','component'],{cwd:directory,timeout:10_000});
  const entries=childProcess.execFileSync(command.command,command.listArgs,{cwd:command.cwd,encoding:'utf8',timeout:10_000});
  assert.match(entries,/component\/LICENSE/);
  childProcess.execFileSync(command.command,command.extractArgs,{cwd:command.cwd,timeout:10_000});
  assert.equal(await readFile(join(directory,'component/LICENSE'),'utf8'),original);
});

test('complete Rust distribution notices preserve external licenses without requesting them from the Rust source tree',async t=>{
  const root=await mkdtemp(join(tmpdir(),'dynamicx-legal-fixture-')),sysroot=join(root,'toolchain'),cargoHome=join(root,'cargo-home');
  const originalEnvironment=new Map(['CARGO_HOME','CARGO_TARGET_DIR','DYNAMICX_RUST_SRC'].map(name=>[name,process.env[name]])),fetches=[];
  t.after(async()=>{
    t.mock.restoreAll();syncBuiltinESMExports();
    for(const [name,value] of originalEnvironment){if(value===undefined)delete process.env[name];else process.env[name]=value;}
    await rm(root,{recursive:true,force:true});
  });
  process.env.CARGO_HOME=cargoHome;
  process.env.CARGO_TARGET_DIR=join(root,'target');delete process.env.DYNAMICX_RUST_SRC;
  async function put(path,contents){await mkdir(dirname(path),{recursive:true});await writeFile(path,contents);}
  const projectLicense='DynamicX synthetic project license fixture\n';
  await put(join(root,'LICENSE'),projectLicense);
  const packages={};
  for(const name of ['production-fixture','esbuild','vite']){
    const location='node_modules/'+name;
    packages[location]={version:'1.0.0',license:'MIT',dev:name!=='production-fixture'};
    await put(join(root,location,'package.json'),JSON.stringify({name,version:'1.0.0',license:'MIT'}));
    await put(join(root,location,'LICENSE'),`Original full license fixture for ${name}.\n`);
  }
  await put(join(root,'package-lock.json'),JSON.stringify({lockfileVersion:3,packages}));
  const checksum='a'.repeat(64),commit='b'.repeat(40);
  await put(join(root,'Cargo.lock'),`version = 4\n\n[[package]]\nname = "engine-dependency"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "${checksum}"\n`);
  const crate=join(cargoHome,'registry/src/fixture/engine-dependency-1.0.0');
  await put(join(crate,'.cargo-checksum.json'),JSON.stringify({package:checksum,files:{}}));
  await put(join(crate,'Cargo.toml'),'[package]\nname = "engine-dependency"\nversion = "1.0.0"\nlicense = "MIT"\n');
  await put(join(crate,'LICENSE'),'Original engine dependency license.\n');
  const library=join(sysroot,'lib/rustlib/src/rust/library'),docs=join(sysroot,'share/doc/rust');
  await put(join(library,'core/Cargo.toml'),'[package]\nname = "core"\nversion = "0.0.0"\n');
  await put(join(library,'Cargo.lock'),'version = 4\n\n[[package]]\nname = "std"\nversion = "0.0.0"\n');
  await put(join(library,'compiler-builtins/LICENSE.txt'),'Original compiler-builtins MIT and LLVM exception notices.\n');
  for(const name of ['LICENSE-MIT','LICENSE-APACHE','COPYRIGHT'])await put(join(docs,name),`Original Rust ${name} fixture.\n`);
  const html='<html><h1>Copyright notices for The Rust Standard Library</h1>\n<h2 id="in-tree-files">In-tree files</h2>\n<b>License:</b> Apache-2.0 OR MIT\n<h2 id="out-of-tree-dependencies">Out-of-tree dependencies</h2>\n<p><b>License:</b> BSL-1.0</p><pre>Complete original external BSL license fixture.</pre>\n</html>';
  await put(join(docs,'COPYRIGHT-library.html'),html);
  t.mock.method(childProcess,'execFileSync',(command,args)=>{
    if(command==='rustc'&&args[0]==='--version')return `rustc 1.100.1\nrelease: 1.100.1\ncommit-hash: ${commit}\ncommit-date: 2026-11-25\n`;
    if(command==='rustc'&&args[0]==='--print')return sysroot;
    if(command==='cargo'&&args.includes('std'))return 'std v0.0.0\r\n';
    if(command==='cargo'&&args.includes('dynamicx-engine'))return 'engine-dependency v1.0.0\tMIT\thttps://example.invalid/engine-dependency\r\n';
    throw new Error(`Unexpected fixture command ${command} ${args.join(' ')}`);
  });
  syncBuiltinESMExports();
  const metadata={files:{type:'root',children:[{type:'directory',name:'.',license:{spdx:'Apache-2.0 OR MIT',copyright:['Rust fixture authors']},children:[{type:'directory',name:'library/core/src/unicode',license:{spdx:'Unicode-3.0',copyright:['Unicode fixture authors']}},{type:'directory',name:'src/unrelated-tool',license:{spdx:'BSL-1.0',copyright:['Unrelated tool fixture authors']}}]}]}};
  t.mock.method(globalThis,'fetch',async url=>{
    fetches.push(url);
    if(url===`https://raw.githubusercontent.com/rust-lang/rust/${commit}/license-metadata.json`)return new Response(JSON.stringify(metadata));
    if(new RegExp(`/rust/${commit}/LICENSES/(?:MIT|Apache-2.0|Unicode-3.0)\\.txt$`).test(url))return new Response(`Original exact-source license fixture: ${url}\n`);
    if(url.startsWith('https://raw.githubusercontent.com/nodejs/node/'))return new Response('Node.js and V8 full license fixture.\n'.repeat(2000));
    throw new Error(`Unexpected license download: ${url}`);
  });
  const result=await generateLegalNotices(root,join(root,'work')),notices=result.notices.toString();
  assert.equal(result.license.toString(),projectLicense);
  assert(notices.includes(html),'full original distribution HTML must remain intact');
  assert(notices.includes('Original engine dependency license.'));
  assert(notices.includes('Original full license fixture for production-fixture.'));
  for(const name of ['esbuild','vite'])assert(notices.includes(`Original full license fixture for ${name}.`));
  assert.doesNotMatch(notices,/javascript-obfuscator/);
  assert(notices.includes('Unicode fixture authors'));
  assert(!fetches.some(url=>url.includes('/LICENSES/BSL-1.0.txt')));
  assert(fetches.some(url=>url.endsWith('/license-metadata.json')));
  assert.deepEqual(await readFile(join(root,'work/THIRD-PARTY-NOTICES.txt')),result.notices);
});
