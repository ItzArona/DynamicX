import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';

const legalName=/^(?:licen[cs]es?|copying|notices?|copyright|unlicense|third[-_ ]?party[-_ ]?(?:licen[cs]es?|notices?))(?:$|[-_.])/i;
// These build dependencies inject executable helpers/templates into shipped JS.
const generatedCodePackages=new Set(['esbuild','vite']);
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const portable=path=>path.split(sep).join('/');
const text=bytes=>bytes.toString('utf8');

function run(root,command,args,env={}){
  try{return execFileSync(command,args,{cwd:root,encoding:'utf8',timeout:60_000,maxBuffer:32*1024*1024,env:{...process.env,...env,CARGO_TERM_COLOR:'never'}}).trim();}
  catch(error){throw new Error(`Cannot collect licenses: ${command} ${args.join(' ')} failed: ${error.stderr?.toString().trim()||error.message}`);}
}
async function optional(file){try{return await readFile(file);}catch(error){if(error.code==='ENOENT')return;throw error;}}
function nonempty(bytes,label){if(!bytes?.length||!text(bytes).trim()||bytes.includes(0))throw new Error(`Missing or invalid license text: ${label}`);return bytes;}

// Only immutable version/commit URLs are used. Failed downloads never become cache entries.
async function download(cache,url,limit=8*1024*1024){
  const file=join(cache,sha256(url));
  const cached=await optional(file);if(cached?.length)return cached;
  await mkdir(cache,{recursive:true});
  for(let attempt=1;attempt<=3;attempt++){
    try{
      const response=await fetch(url,{signal:AbortSignal.timeout(30_000)});
      if(!response.ok){const error=new Error(`HTTP ${response.status} fetching ${url}`);error.permanent=response.status>=400&&response.status<500&&response.status!==408&&response.status!==429;throw error;}
      if(Number(response.headers.get('content-length'))>limit)throw new Error(`License source exceeds ${limit} bytes: ${url}`);
      const chunks=[];let length=0;
      for await(const chunk of response.body){length+=chunk.length;if(length>limit)throw new Error(`License source exceeds ${limit} bytes: ${url}`);chunks.push(chunk);}
      const bytes=Buffer.concat(chunks);if(!bytes.length)throw new Error(`Empty license source: ${url}`);
      const temporary=file+`.${process.pid}.tmp`;await writeFile(temporary,bytes);await rename(temporary,file);return bytes;
    }catch(error){if(error.permanent||attempt===3)throw error;process.stderr.write(`License download retry ${attempt}/3: ${error.message}\n`);}
  }
}
async function firstText(candidates){for(const file of candidates){const bytes=await optional(file);if(bytes?.length)return {name:portable(file),bytes};}}
function block(label,source,documents){
  if(!documents.length)throw new Error(`No license or copyright files found for ${label}`);
  return `\n${'='.repeat(78)}\n${label}\n${source}\n${'='.repeat(78)}\n`+documents.map(({name,bytes})=>`\n--- ${name} ---\n${text(nonempty(bytes,`${label}: ${name}`))}\n`).join('');
}
async function legalFiles(directory,{recursive=false,prefix='',skip=new Set()}={}){
  const result=[];
  async function visit(dir,subpath,insideLegal=false){
    for(const entry of (await readdir(dir,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name,'en'))){
      if(skip.has(entry.name)||['.git','node_modules','target'].includes(entry.name))continue;
      const file=join(dir,entry.name),name=subpath?subpath+'/'+entry.name:entry.name,legal=insideLegal||legalName.test(entry.name);
      if(entry.isDirectory()&&(recursive||legal))await visit(file,name,legal);
      else if(entry.isFile()&&legal)result.push({name:prefix+name,bytes:nonempty(await readFile(file),file)});
    }
  }
  await visit(directory,'');return result;
}

async function npmNotices(root){
  const lock=JSON.parse(await readFile(join(root,'package-lock.json'),'utf8'));
  if(!lock.packages)throw new Error('package-lock.json must include the installed package map');
  const sections=[],includedGenerators=new Set();
  for(const [location,locked] of Object.entries(lock.packages).sort(([a],[b])=>a.localeCompare(b,'en'))){
    const packageName=location.slice(location.lastIndexOf('node_modules/')+'node_modules/'.length),generator=generatedCodePackages.has(packageName);
    if(!/(?:^|\/)node_modules\//.test(location)||(locked.dev&&!generator)||locked.link)continue;
    const directory=resolve(root,location),manifestBytes=await optional(join(directory,'package.json'));
    if(!manifestBytes&&locked.optional)continue; // An absent optional platform package is not distributed.
    if(!manifestBytes)throw new Error(`Missing installed production dependency ${location}; run npm ci`);
    const manifest=JSON.parse(text(manifestBytes));
    if(manifest.version!==locked.version)throw new Error(`Installed ${location} does not match package-lock.json`);
    const documents=await legalFiles(directory);
    if(generator)includedGenerators.add(packageName);
    sections.push(block(`npm: ${manifest.name} ${manifest.version}`,`Source: ${location}\nDeclared license: ${manifest.license||locked.license||'see original license files'}${generator?'\nBuild tool retained here because its runtime helpers/templates may occur in generated JavaScript.':''}`,documents));
  }
  if(!sections.length)throw new Error('No production npm dependency licenses were collected');
  for(const name of generatedCodePackages)if(!includedGenerators.has(name))throw new Error(`Missing generated-code license dependency ${name}`);
  return sections.join('');
}

async function nodeNotices(cache){
  const bin=dirname(realpathSync(process.execPath)),prefix=dirname(bin);
  const candidates=[join(bin,'LICENSE'),join(prefix,'LICENSE'),...['node','nodejs','nodejs-lts'].flatMap(name=>[join(prefix,'share/doc',name,'LICENSE'),join(prefix,'share/doc',name,'copyright')])];
  let document;
  // A distributor may ship a short packaging notice instead of Node's complete license.
  for(const file of candidates){const bytes=await optional(file);if(bytes&&text(bytes).includes('Node.js')&&text(bytes).includes('V8')&&bytes.length>50_000){document={name:`Node.js ${process.version} LICENSE (installed distribution)`,bytes};break;}}
  const url=`https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`;
  if(!document)document={name:`Node.js ${process.version} LICENSE`,bytes:await download(cache,url)};
  if(!text(document.bytes).includes('Node.js')||!text(document.bytes).includes('V8'))throw new Error('Node license source does not contain the complete runtime third-party notices');
  return block(`Node.js ${process.version}`,`Upstream: ${url}\nIncludes Node.js and the third-party notices supplied with its runtime.`,[document]);
}

// Cargo.lock's package identifiers/checksums use TOML basic strings; these fields
// share JSON string escaping. We do not parse dependency expressions ourselves.
function lockPackages(contents){
  return contents.split(/^\[\[package\]\]\s*$/m).slice(1).map(section=>{
    const field=name=>{const value=new RegExp(`^${name} = ("(?:[^"\\\\]|\\\\.)*")\\s*$`,'m').exec(section)?.[1];return value?JSON.parse(value):undefined;};
    return {name:field('name'),version:field('version'),source:field('source'),checksum:field('checksum')};
  });
}
// GNU tar can treat a drive-letter archive path as a remote host. Keep the
// archive argument relative, and prefer Windows' libarchive build over Git's tar.
export function archiveInvocation(archive,platform=process.platform,env=process.env){
  const paths=platform==='win32'?win32:posix,systemRoot=env.SystemRoot||env.SYSTEMROOT||env.WINDIR;
  const command=platform==='win32'&&systemRoot?win32.join(systemRoot,'System32','tar.exe'):'tar';
  const name=paths.basename(archive);
  return {command,cwd:paths.dirname(archive),listArgs:['-tf',name],extractArgs:['-xf',name,'-C','.']};
}
async function unpack(cache,archive,component,bytes){
  const destination=join(cache,component),marker=join(destination,'.dynamicx-license-source');
  const checksum=sha256(bytes);
  if(text(await optional(marker)||Buffer.alloc(0))===checksum)return destination;
  await mkdir(cache,{recursive:true});await writeFile(archive,bytes);
  const tar=archiveInvocation(archive);
  const entries=run(tar.cwd,tar.command,tar.listArgs).split(/\r?\n/);
  if(entries.some(name=>!(name===component||name.startsWith(component+'/'))||name.includes('\\')||name.split('/').includes('..')||isAbsolute(name)))throw new Error(`Unsafe paths in verified license source ${component}`);
  await rm(destination,{recursive:true,force:true});
  run(tar.cwd,tar.command,tar.extractArgs);await writeFile(marker,checksum);return destination;
}
async function crateDirectory(root,cache,registryDirectories,entry){
  if(!entry?.name||!entry.version||!entry.source?.startsWith('registry+')||!/^[a-f0-9]{64}$/.test(entry.checksum||''))throw new Error(`Unsupported or incomplete locked crate source: ${entry?.name||'unknown'}`);
  const folder=`${entry.name}-${entry.version}`;
  for(const registry of registryDirectories){
    const candidate=join(registry,folder),checksum=await optional(join(candidate,'.cargo-checksum.json'));
    if(checksum&&JSON.parse(text(checksum)).package===entry.checksum)return candidate;
  }
  if(entry.source!=='registry+https://github.com/rust-lang/crates.io-index')throw new Error(`Missing installed license source for ${entry.name}; only crates.io downloads are supported`);
  const bytes=await download(cache,`https://static.crates.io/crates/${entry.name}/${folder}.crate`,32*1024*1024);
  if(sha256(bytes)!==entry.checksum)throw new Error(`Cargo.lock checksum mismatch for license source ${folder}`);
  return unpack(join(cache,'crates'),join(cache,'crates',folder+'.crate'),folder,bytes);
}
async function crateDocuments(directory){
  const documents=await legalFiles(directory),manifest=await readFile(join(directory,'Cargo.toml'),'utf8');
  const packageSection=manifest.split(/^\[package\]\s*$/m)[1]?.split(/^\[/m)[0]||'';
  const named=/^license[-_]file\s*=\s*"([^"]+)"/m.exec(packageSection)?.[1];
  if(named&&!documents.some(document=>document.name===portable(named))){
    const file=resolve(directory,named),within=relative(directory,file);
    if(isAbsolute(within)||within==='..'||within.startsWith('..'+sep))throw new Error(`Crate license-file escapes its package: ${file}`);
    documents.push({name:portable(named),bytes:nonempty(await optional(file),file)});
  }
  return documents;
}
async function rustDependencies(root,cache,registryDirectories){
  // Unlike full cargo metadata, this excludes dev-only packages from the source
  // requirements. --offline/--locked also prevent license generation changing resolution.
  const tree=run(root,'cargo',['tree','--locked','--offline','--target','wasm32-unknown-unknown','-p','dynamicx-engine','--edges','normal,build','--prefix','none','--no-dedupe','--format','{p}\t{l}\t{r}']);
  const locked=lockPackages(await readFile(join(root,'Cargo.lock'),'utf8')),seen=new Set(),sections=[];
  for(const line of tree.split(/\r?\n/)){
    const [description,license,repository]=line.split('\t'),match=/^([\w-]+) v([\w.+-]+)(?: |$)/.exec(description);
    if(!match)throw new Error(`Unrecognized Cargo dependency: ${description}`);
    const [,name,version]=match,key=`${name}@${version}`;if(name==='dynamicx-engine'||seen.has(key))continue;seen.add(key);
    const entries=locked.filter(entry=>entry.name===name&&entry.version===version);
    if(entries.length!==1)throw new Error(`Ambiguous locked Cargo license source: ${key}`);
    const directory=await crateDirectory(root,cache,registryDirectories,entries[0]);
    sections.push(block(`Rust crate: ${name} ${version}`,`Source: ${repository||entries[0].source}\nDeclared license: ${license}\nIncludes procedural-macro dependencies conservatively.`,await crateDocuments(directory)));
  }
  if(!sections.length)throw new Error('No Rust engine dependency licenses were collected');
  return sections.join('');
}

export function rustSourceArchive(version,platform=process.platform){
  const stable=/^\d+\.\d+\.\d+$/.test(version.release||'');
  const channel=/^\d+\.\d+\.\d+-(nightly|beta)(?:[.-][\w.-]+)?$/.exec(version.release||'')?.[1];
  if(!stable&&(!channel||!/^\d{4}-\d{2}-\d{2}$/.test(version.date||'')))throw new Error(`No official rust-src URL for ${version.release}; set DYNAMICX_RUST_SRC to matching sources.`);
  const component=`rust-src-${stable?version.release:channel}`;
  const base='https://static.rust-lang.org/dist'+(stable?'':`/${version.date}`);
  // Nightly/beta archive names repeat across dates; neither archives nor extracted
  // sources may share a cache entry across distinct toolchain releases.
  const cacheKey=stable?component:`${component}-${version.date}`;
  // Windows' bundled tar can stall on Rust's xz archives. Use official gzip there.
  const filename=component+(platform==='win32'?'.tar.gz':'.tar.xz');
  return {component,filename,url:`${base}/${filename}`,cacheKey};
}
async function rustSources(root,cache,targetDir,sysroot,version){
  const supplied=process.env.DYNAMICX_RUST_SRC?resolve(root,process.env.DYNAMICX_RUST_SRC):undefined;
  const {component,filename,url,cacheKey}=rustSourceArchive(version);
  const candidates=[supplied,join(sysroot,'lib/rustlib/src/rust/library'),join(targetDir,'wasm-build',cacheKey,component,'rust-src/lib/rustlib/src/rust/library')].filter(Boolean);
  for(const library of candidates)if(existsSync(join(library,'core/Cargo.toml'))&&existsSync(join(library,'Cargo.lock')))return library;
  if(supplied)throw new Error('DYNAMICX_RUST_SRC does not contain the matching standard-library sources');
  const bytes=await download(cache,url,128*1024*1024);
  const expected=text(await download(cache,url+'.sha256')).trim().split(/\s+/)[0];
  if(!/^[a-f0-9]{64}$/.test(expected)||sha256(bytes)!==expected)throw new Error(`Official rust-src checksum mismatch for ${version.release}`);
  const sourceCache=join(cache,'rust-src',cacheKey);
  const directory=await unpack(sourceCache,join(sourceCache,filename),component,bytes);
  const library=join(directory,'rust-src/lib/rustlib/src/rust/library');
  if(!existsSync(join(library,'core/Cargo.toml'))||!existsSync(join(library,'Cargo.lock')))throw new Error('Official rust-src archive lacks standard-library sources');
  return library;
}
async function rustStandardLibrary(root,cache,targetDir,registryDirectories){
  const verbose=run(root,'rustc',['--version','--verbose']),sysroot=run(root,'rustc',['--print','sysroot']);
  const version={release:/^release:\s*(\S+)/m.exec(verbose)?.[1],commit:/^commit-hash:\s*([a-f0-9]{40})/m.exec(verbose)?.[1],date:/^commit-date:\s*(\d{4}-\d{2}-\d{2})/m.exec(verbose)?.[1]};
  if(!version.release||!version.commit||!version.date)throw new Error('Cannot determine the exact Rust release/commit for standard-library notices');
  const upstream=`https://raw.githubusercontent.com/rust-lang/rust/${version.commit}`;
  const library=await rustSources(root,cache,targetDir,sysroot,version);
  const docRoots=[join(sysroot,'share/doc/rust'),join(sysroot,'share/doc/rust/html')];
  let parent=dirname(library);
  for(let depth=0;depth<7;depth++){docRoots.push(parent);const next=dirname(parent);if(next===parent)break;parent=next;}
  const documents=[];
  for(const name of ['LICENSE-MIT','LICENSE-APACHE','COPYRIGHT']){
    const local=await firstText(docRoots.map(directory=>join(directory,name)));
    documents.push({name,bytes:local?.bytes||await download(cache,`${upstream}/${name}`)});
  }
  const notice=await firstText(docRoots.map(directory=>join(directory,'COPYRIGHT-library.html'))),licenseIds=new Set();
  const addIds=expression=>{for(const id of expression.match(/[A-Za-z][A-Za-z0-9.+-]*/g)||[])if(!['AND','OR','WITH'].includes(id))licenseIds.add(id);};
  if(notice&&text(notice.bytes).includes('Rust Standard Library'))documents.push({name:'COPYRIGHT-library.html (original complete document)',bytes:notice.bytes});
  // Official binary distributions append external-crate licenses to this HTML;
  // those identifiers need not exist in Rust's LICENSES directory. Keep that
  // document whole, but use exact-source metadata to locate in-tree license text.
  const metadata=JSON.parse(text(await download(cache,`${upstream}/license-metadata.json`))),attributions=[];
  function visit(node,parentPath=''){
    const path=node.name?[parentPath,node.name].filter(value=>value&&value!=='.').join('/'):parentPath;
    const paths=node.type==='group'?[...(node.files||[]),...(node.directories||[])].map(name=>[path,name].filter(Boolean).join('/')):[path||'.'];
    const relevant=paths.filter(value=>value==='.'||value==='library'||value.startsWith('library/'));
    if(relevant.length&&node.license){attributions.push({paths:relevant,...node.license});addIds(node.license.spdx);}
    for(const child of node.children||[])visit(child,path);
  }
  visit(metadata.files);
  if(!attributions.length)throw new Error('Rust license metadata contains no standard-library attributions');
  documents.push({name:'Standard-library attributions from exact-commit license-metadata.json',bytes:Buffer.from(JSON.stringify(attributions,null,2)+'\n')});
  if(!licenseIds.has('MIT')||!licenseIds.has('Apache-2.0'))throw new Error('Incomplete Rust standard-library license metadata');
  for(const id of [...licenseIds].sort()){
    const local=await firstText(docRoots.flatMap(directory=>[join(directory,'licenses',id+'.txt'),join(directory,'LICENSES',id+'.txt')]));
    documents.push({name:`LICENSES/${id}.txt`,bytes:local?.bytes||await download(cache,`${upstream}/LICENSES/${id}.txt`)});
  }
  documents.push(...await legalFiles(library,{recursive:true,prefix:'library/',skip:new Set(['vendor'])}));
  if(!documents.some(document=>/compiler[-_]builtins.*LICENSE/i.test(document.name)))throw new Error('Rust source is missing compiler-builtins license text');
  const sections=[block(`Rust standard library ${version.release}`,`Source commit: ${version.commit}\nIn-tree notices are retained in full. External crates follow the wasm32-unknown-unknown standard-library dependency graph.`,documents)];
  const args=['tree','--locked','--offline','--manifest-path',join(library,'Cargo.toml'),'--target','wasm32-unknown-unknown','-p','std','--features','backtrace,panic-unwind','--edges','normal,build','--prefix','none','--format','{p}'];
  // Standard-library manifests enable Cargo features even on stable releases.
  // Include build-std's default features even when panic=abort/linker GC removes code.
  // This only resolves their graph; it neither compiles nor downloads any crates.
  if(existsSync(join(library,'vendor')))args.push('--config','source.crates-io.replace-with="dynamicx-license-vendor"','--config','source.dynamicx-license-vendor.directory='+JSON.stringify(join(library,'vendor')));
  const tree=run(root,'cargo',args,{RUSTC_BOOTSTRAP:'1'}),selected=new Set(tree.split(/\r?\n/).map(line=>/^([\w-]+) v([\w.+-]+)(?: |$)/.exec(line)).filter(Boolean).map(match=>`${match[1]}@${match[2]}`));
  if(!selected.has('std@0.0.0'))throw new Error('Cannot identify the Rust standard-library dependency graph');
  for(const entry of lockPackages(await readFile(join(library,'Cargo.lock'),'utf8')).filter(entry=>entry.source&&selected.has(`${entry.name}@${entry.version}`))){
    const vendored=join(library,'vendor',`${entry.name}-${entry.version}`);
    const directory=existsSync(join(vendored,'Cargo.toml'))?vendored:await crateDirectory(root,cache,registryDirectories,entry);
    sections.push(block(`Rust standard-library dependency: ${entry.name} ${entry.version}`,`Source: ${entry.source}\nCargo.lock SHA-256: ${entry.checksum}`,await crateDocuments(directory)));
  }
  return sections.join('');
}

/** Packaging must fail if a runtime dependency has no complete legal text.
 * Dependency locks remain read-only; downloads are pinned and cached under target/.
 */
export async function generateLegalNotices(root,workDir){
  root=resolve(root);workDir=resolve(workDir);
  const license=nonempty(await readFile(join(root,'LICENSE')),'DynamicX LICENSE');
  const targetDir=resolve(root,process.env.CARGO_TARGET_DIR||'target'),cache=join(targetDir,'legal-notices');
  const cargoRoot=process.env.CARGO_HOME?resolve(root,process.env.CARGO_HOME):join(homedir(),'.cargo');
  const registryRoot=join(cargoRoot,'registry/src');
  const registryDirectories=existsSync(registryRoot)?(await readdir(registryRoot,{withFileTypes:true})).filter(entry=>entry.isDirectory()).map(entry=>join(registryRoot,entry.name)):[];
  const sections=await Promise.all([nodeNotices(cache),npmNotices(root),rustDependencies(root,cache,registryDirectories),rustStandardLibrary(root,cache,targetDir,registryDirectories)]);
  const notices=Buffer.from('DynamicX third-party notices\n\nThird-party components retain their original ownership and license terms.\nThe proprietary DynamicX LICENSE does not replace or restrict those terms.\nMinecraft/Mojang resources remain separately owned. Optional resource bundles are supplied by the builder; inclusion grants no redistribution license. See build-info.json for embedded resource targets.\n\nOriginal license and notice bodies follow in full. Dependency sets are conservative;\nnot every listed module is necessarily retained by the bundler or linker.\n'+sections.join(''));
  await mkdir(workDir,{recursive:true});await writeFile(join(workDir,'LICENSE'),license);await writeFile(join(workDir,'THIRD-PARTY-NOTICES.txt'),notices);
  return {license,notices};
}
