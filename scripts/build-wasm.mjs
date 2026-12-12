#!/usr/bin/env node
/** Source-built toolchains may lack a precompiled Wasm std. The fallback needs
 * rust-src matching the compiler release; a different version can fail inside std.
 * Keep downloaded sources under target/ so shared or read-only sysroots stay untouched.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { archiveInvocation, rustSourceArchive } from './legal-notices.mjs';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const target='wasm32-unknown-unknown';
const targetDir=resolve(root,process.env.CARGO_TARGET_DIR||'target');
const artifact=join(targetDir,target,'release','dynamicx_engine.wasm');
const cache=join(targetDir,'wasm-build');
function probe(command,args=[],cwd=root){const result=spawnSync(command,args,{cwd,encoding:'utf8',timeout:30000});return result.status===0?result.stdout.trim():undefined;}
async function run(command,args,env=process.env,cwd=root){
  await new Promise((ok,bad)=>{const child=spawn(command,args,{cwd,env,stdio:'inherit'});child.on('error',bad);child.on('exit',(code,signal)=>code===0?ok():bad(new Error(`${command} failed (${signal||code})`)));});
}
async function hasTarget(){const dir=probe('rustc',['--print','target-libdir','--target',target]);if(!dir||!existsSync(dir))return false;return (await readdir(dir)).some(name=>/^libstd-.*\.rlib$/.test(name));}
async function sha256(file){const hash=createHash('sha256');for await(const data of createReadStream(file))hash.update(data);return hash.digest('hex');}
async function download(url,path){
  for(let attempt=1;attempt<=3;attempt++){
    const temporary=path+'.partial';
    try{
      const response=await fetch(url,{signal:AbortSignal.timeout(120000)});
      if(!response.ok||!response.body)throw new Error(`${response.status} downloading ${url}`);
      await pipeline(Readable.fromWeb(response.body),createWriteStream(temporary));await rename(temporary,path);return;
    }catch(error){await rm(temporary,{force:true});if(attempt===3)throw error;process.stderr.write(`Download retry ${attempt}: ${error.message}\n`);}
  }
}
async function rustSources(sysroot,versionInfo){
  const installed=join(sysroot,'lib','rustlib','src','rust','library');
  const provided=process.env.DYNAMICX_RUST_SRC?resolve(process.env.DYNAMICX_RUST_SRC):installed;
  if(existsSync(join(provided,'core','Cargo.toml'))&&existsSync(join(provided,'Cargo.lock')))return provided;
  if(process.env.DYNAMICX_RUST_SRC)throw new Error('DYNAMICX_RUST_SRC must point to the matching rust/library directory (with Cargo.lock).');
  const release=/^release:\s*(\S+)/m.exec(versionInfo)?.[1],date=/^commit-date:\s*(\S+)/m.exec(versionInfo)?.[1];
  if(!release)throw new Error('Could not determine Rust release for rust-src. Install rust-src or set DYNAMICX_RUST_SRC.');
  const {component,filename,url,cacheKey}=rustSourceArchive({release,date});
  const sourceCache=join(cache,cacheKey);
  await mkdir(sourceCache,{recursive:true});const archive=join(sourceCache,filename),checksum=archive+'.sha256';
  const extracted=join(sourceCache,component,'rust-src','lib','rustlib','src','rust','library');
  if(!existsSync(archive)){
    process.stderr.write(`Downloading matching Rust source component ${release} into ${sourceCache}\n`);
    await download(url,archive);
  }
  if(!existsSync(checksum))await download(url+'.sha256',checksum);
  const expected=(await readFile(checksum,'utf8')).trim().split(/\s+/)[0];
  if(!/^[a-f0-9]{64}$/.test(expected)||await sha256(archive)!==expected){await rm(archive,{force:true});throw new Error('Official rust-src SHA-256 verification failed; removed the cached archive. Retry the build.');}
  if(!existsSync(join(extracted,'Cargo.lock'))){
    const tar=archiveInvocation(archive),listing=probe(tar.command,tar.listArgs,tar.cwd);if(!listing)throw new Error('tar is required to unpack rust-src.');
    if(listing.split(/\r?\n/).some(path=>!path.startsWith(component+'/')&&path!==component||path.split('/').includes('..')||path.startsWith('/')||path.includes('\\')))throw new Error('Unexpected rust-src archive paths.');
    await run(tar.command,tar.extractArgs,process.env,tar.cwd);
  }
  if(!existsSync(join(extracted,'core','Cargo.toml'))||!existsSync(join(extracted,'Cargo.lock')))throw new Error('rust-src archive lacks the standard-library workspace.');
  return extracted;
}

async function main(){
  const versionInfo=probe('rustc',['--version','--verbose']),sysroot=probe('rustc',['--print','sysroot']);
  if(!versionInfo||!sysroot)throw new Error('Rust and Cargo are required to build the engine.');
  let prebuilt=await hasTarget();
  if(!prebuilt&&probe('rustup',['--version'])){
    try{await run('rustup',['target','add',target]);prebuilt=await hasTarget();}catch(error){process.stderr.write(`Prebuilt target unavailable; compiling std from matching sources. ${error.message}\n`);}
  }
  const args=['build','--locked','-p','dynamicx-engine','--lib','--release','--target',target];
  const env={...process.env,CARGO_TARGET_DIR:targetDir};
  // The host replaces a trapped Wasm instance; unwinding across this ABI is unsupported.
  const flags='-C\x1fpanic=abort';
  env.CARGO_ENCODED_RUSTFLAGS=process.env.CARGO_ENCODED_RUSTFLAGS?process.env.CARGO_ENCODED_RUSTFLAGS+'\x1f'+flags:flags;
  if(process.env.RUSTFLAGS&&!process.env.CARGO_ENCODED_RUSTFLAGS)process.stderr.write('Wasm build uses explicit panic=abort flags. Use CARGO_ENCODED_RUSTFLAGS to provide additional target flags.\n');
  if(!prebuilt){
    const sources=await rustSources(sysroot,versionInfo);
    env.RUSTC_BOOTSTRAP='1';
    // Cargo's source-root override avoids writing rust-src into a read-only Termux sysroot.
    // It expects the library workspace itself, not the enclosing rust source directory.
    env.__CARGO_TESTS_ONLY_SRC_ROOT=sources;
    if(!env.CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_LINKER&&probe('wasm-ld',['--version']))env.CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_LINKER='wasm-ld';
    args.push('-Z','build-std=std,panic_abort');
    process.stderr.write(`Compiling wasm std with ${sources}\n`);
  }
  await run('cargo',args,env);
  const bytes=await readFile(artifact),module=await WebAssembly.compile(bytes),imports=WebAssembly.Module.imports(module);
  if(imports.length)throw new Error('Engine unexpectedly requires host imports: '+JSON.stringify(imports));
  const instance=await WebAssembly.instantiate(module,{}),exports=instance.exports;
  if(exports.abi_version?.()!==1||exports.max_input_bytes?.()!==128*1024*1024)throw new Error('Engine ABI self-check failed.');
  for(const name of ['memory','alloc','dealloc','run'])if(!(name in exports))throw new Error(`Missing Wasm export ${name}`);
  process.stdout.write(`Built ${artifact} (${bytes.length} bytes, no host imports, ABI 1)\n`);
}
main().catch(error=>{process.stderr.write(`Wasm build failed: ${error.stack||error}\n`);process.exitCode=1;});
