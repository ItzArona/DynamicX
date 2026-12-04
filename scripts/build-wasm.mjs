#!/usr/bin/env node
/** Build the pure Rust engine for Wasm without a WASI runtime or native engine sidecar.
 * Standard rustup toolchains use the prebuilt wasm target. Termux/source-built Rust
 * falls back to a matching, checksum-verified rust-src component inside target/.
 * Nothing is copied into the host sysroot and HOME/CODEX_HOME are never changed.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const target='wasm32-unknown-unknown';
const targetDir=resolve(root,process.env.CARGO_TARGET_DIR||'target');
const artifact=join(targetDir,target,'release','dynamicx_engine.wasm');
const cache=join(targetDir,'wasm-build');
function probe(command,args=[]){const result=spawnSync(command,args,{cwd:root,encoding:'utf8',timeout:30000});return result.status===0?result.stdout.trim():undefined;}
async function run(command,args,env=process.env){
  await new Promise((ok,bad)=>{const child=spawn(command,args,{cwd:root,env,stdio:'inherit'});child.on('error',bad);child.on('exit',(code,signal)=>code===0?ok():bad(new Error(`${command} failed (${signal||code})`)));});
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
  let component,base;
  if(/^\d+\.\d+\.\d+$/.test(release)){component=`rust-src-${release}`;base='https://static.rust-lang.org/dist';}
  else if(/-(nightly|beta)/.test(release)&&/^\d{4}-\d{2}-\d{2}$/.test(date||'')){component=`rust-src-${release.includes('nightly')?'nightly':'beta'}`;base=`https://static.rust-lang.org/dist/${date}`;}
  else throw new Error(`No official rust-src URL for ${release}; set DYNAMICX_RUST_SRC to matching sources.`);
  await mkdir(cache,{recursive:true});const archive=join(cache,component+'.tar.xz'),checksum=archive+'.sha256';
  const extracted=join(cache,component,'rust-src','lib','rustlib','src','rust','library');
  if(!existsSync(archive)){
    process.stderr.write(`Downloading matching Rust source component ${release} into ${cache}\n`);
    await download(`${base}/${component}.tar.xz`,archive);
  }
  if(!existsSync(checksum))await download(`${base}/${component}.tar.xz.sha256`,checksum);
  const expected=(await readFile(checksum,'utf8')).trim().split(/\s+/)[0];
  if(!/^[a-f0-9]{64}$/.test(expected)||await sha256(archive)!==expected){await rm(archive,{force:true});throw new Error('Official rust-src SHA-256 verification failed; removed the cached archive. Retry the build.');}
  if(!existsSync(join(extracted,'Cargo.lock'))){
    const listing=probe('tar',['-tf',archive]);if(!listing)throw new Error('tar with xz support is required to unpack rust-src.');
    if(listing.split('\n').some(path=>!path.startsWith(component+'/')&&path!==component||path.split('/').includes('..')||path.startsWith('/')))throw new Error('Unexpected rust-src archive paths.');
    await run('tar',['-xf',archive,'-C',cache]);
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
  const args=['build','-p','dynamicx-engine','--lib','--release','--target',target];
  const env={...process.env,CARGO_TARGET_DIR:targetDir};
  // Abort is explicit for the wasm host contract; recoverable input errors remain JSON.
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
