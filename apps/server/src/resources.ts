import { existsSync } from 'node:fs';
import { readFile,writeFile,mkdir,readdir,stat,realpath,rename,rm } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { join,resolve,relative,sep,basename } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parse, type ParseError } from 'jsonc-parser';
import yauzl from 'yauzl';
import { randomUUID } from 'node:crypto';
import { VERSIONS, LATEST_VERSION, blockKey, type BlockDefinition } from './types.js';
import { tgaToPng } from './png.js';
import { storePath, restorePath } from './portable-path.js';

interface Registration { version:string; path:string; source:string; importedAt:string; sourceSize?:number; sourceMtime?:number }
interface Layer { name:string; minimum:string }
interface SourceLayout { baseMinimum:string|null; layers:Layer[] }
interface Pack { registration:Registration; layers:string[]; blocks:Record<string,any>; terrain:Record<string,any> }
const versionNumber=(s:string)=>s.replace(/^vanilla_?/,'').split('.').map(x=>Number(x)||0);
const compare=(a:string,b:string)=>{const av=versionNumber(a),bv=versionNumber(b);for(let i=0;i<Math.max(av.length,bv.length);i++){const d=(av[i]||0)-(bv[i]||0);if(d)return d;}return 0;};
const LEGACY_ALIASES:Readonly<Record<string,string>>=Object.freeze({grass_block:'grass',oak_planks:'planks',oak_log:'log',oak_leaves:'leaves',stone_bricks:'stonebrick',oak_sign:'standing_sign'});
// Mojang's renderer dictionary retains these camelCase keys after game IDs became snake_case.
const LEGACY_RESOURCE_KEYS:Readonly<Record<string,string>>=Object.freeze({pistonArmCollision:'piston_arm_collision',stickyPistonArmCollision:'sticky_piston_arm_collision',invisibleBedrock:'invisible_bedrock',tripWire:'trip_wire',movingBlock:'moving_block',seaLantern:'sea_lantern',concretePowder:'concrete_powder'});
const VANILLA_ID=/^minecraft:[a-z0-9_./-]+$/;
const own=(value:object,key:string)=>Object.prototype.hasOwnProperty.call(value,key);
const WOODS=['oak','spruce','birch','jungle','acacia','dark_oak'];
const COLORS=['white','orange','magenta','light_blue','yellow','lime','pink','gray','silver','cyan','purple','blue','brown','green','red','black'];

export class Resources {
  private registry = new Map<string,Registration>();
  private layouts = new Map<string,SourceLayout>();
  private layerData = new Map<string,Promise<any>>();
  private packs = new Map<string,Pack>();
  private definitions = new Map<string,BlockDefinition>();
  private images = new Map<string,Buffer>();
  private imageBytes=0;
  constructor(private root:string,private data:string) {}
  async init() {
    await mkdir(this.data,{recursive:true});
    const saved=join(this.data,'resources.json');
    if(existsSync(saved)) for(const r of JSON.parse(await readFile(saved,'utf8'))) this.registry.set(r.version,{...r,path:restorePath(r.path,this.root,this.data),source:restorePath(r.source,this.root,this.data)});
    const defaultRoot=process.env.DYNAMICX_RESOURCES || join(this.root,'MinecraftBE-Resources');
    if(!this.registry.has(LATEST_VERSION)&&existsSync(join(defaultRoot,'resource_packs/vanilla/blocks.json'))){
      const apk=join(defaultRoot,`Minecraft_${LATEST_VERSION}.apk`),info=await stat(apk).catch(()=>null);
      this.registry.set(LATEST_VERSION,{version:LATEST_VERSION,path:join(defaultRoot,'resource_packs'),source:info?apk:join(defaultRoot,'resource_packs'),importedAt:new Date().toISOString(),...(info?{sourceSize:info.size,sourceMtime:info.mtimeMs}:{})});
    }
    for(const registration of this.registry.values())if(this.exists(registration))await this.indexSource(registration);
    for(const v of VERSIONS) {
      if(this.sourceFor(v))continue;
      const candidate=join(defaultRoot,`Minecraft_${v}.apk`);
      if(existsSync(candidate)) await this.import(v,candidate);
    }
    await this.save();
  }
  private async save(){await writeFile(join(this.data,'resources.json.tmp'),JSON.stringify([...this.registry.values()].map(r=>({...r,path:storePath(r.path,this.root,this.data),source:storePath(r.source,this.root,this.data)})),null,2));await rename(join(this.data,'resources.json.tmp'),join(this.data,'resources.json'));}
  private exists(registration:Registration){return existsSync(join(registration.path,'vanilla/blocks.json'))&&existsSync(join(registration.path,'vanilla/textures/terrain_texture.json'));}
  private async indexSource(registration:Registration){
    const names=(await readdir(registration.path)).filter(name=>/^vanilla(?:_[\d.]+)?$/.test(name)).sort(compare),layers:Layer[]=[];let baseMinimum:string|null=null;
    for(const name of names){
      const file=join(registration.path,name,'manifest.json');
      const manifest=existsSync(file)?await this.json(file):undefined,minimum=manifest?.header?.min_engine_version;
      const declared=Array.isArray(minimum)&&minimum.length>=3&&minimum.every((n:unknown)=>Number.isInteger(n)&&Number(n)>=0)?minimum.join('.'):null;
      if(name==='vanilla')baseMinimum=declared;
      const named=name==='vanilla'?'0.0.0':name.replace(/^vanilla_/,''),effective=declared&&compare(declared,named)>0?declared:named;
      layers.push({name,minimum:effective});
    }
    this.layouts.set(registration.path,{baseMinimum,layers});
  }
  private covers(registration:Registration,target:string){
    if(!this.exists(registration)||compare(registration.version,target)<0)return false;
    if(registration.version===target)return true;
    const layout=this.layouts.get(registration.path);
    // A newer flat pack cannot establish which blocks existed in an older release.
    // Mojang's versioned vanilla layers and base manifest provide that boundary.
    return !!layout?.baseMinimum&&compare(layout.baseMinimum,target)<=0&&layout.layers.some(layer=>layer.name!=='vanilla');
  }
  private sourceFor(target:string){
    return [...this.registry.values()].filter(registration=>this.covers(registration,target)).sort((a,b)=>compare(a.version,b.version))[0];
  }
  versions(){return VERSIONS.map(version=>{
    const registration=this.sourceFor(version),resourceMode=registration?(registration.version===version?'exact':'shared'):'missing';
    return {version,recommended:version===LATEST_VERSION,available:!!registration,resourceVersion:registration?.version||null,resourceMode:resourceMode as 'exact'|'shared'|'missing',source:registration?.source||null,
      note:registration?(resourceMode==='shared'?`共享 ${registration.version} 官方资源，按项目 ${version} 选择 vanilla 版本层，无需额外复制资源包`:'按项目版本读取本机官方资源层'):`缺少可覆盖 ${version} 的官方资源；可导入包含对应 vanilla 版本层的新版官方 APK 或资源目录`};
  });}
  sources(){return [...this.registry.values()].map(registration=>({version:registration.version,source:registration.source,available:this.exists(registration),targets:VERSIONS.filter(target=>this.sourceFor(target)===registration)}));}
  private identifier(p:Pack,name:string):string|undefined {
    if(!VANILLA_ID.test(name))return undefined;
    const short=name.slice('minecraft:'.length);if(own(p.blocks,short))return short;
    const alias=LEGACY_ALIASES[short];return alias&&own(p.blocks,alias)?alias:undefined;
  }
  async availability(version:string,name:string):Promise<{available:boolean|null;reason?:string}>{
    if(!VERSIONS.includes(version as any))return {available:false,reason:`不支持目标版本 ${version}`};
    if(!VANILLA_ID.test(name))return {available:false,reason:`${name} 不是 Minecraft 官方方块 ID；自定义命名空间需启用对应 Addon`};
    if(name==='minecraft:air')return {available:true};
    let p:Pack;try{p=await this.load(version);}catch(error){return {available:null,reason:(error as Error).message};}
    return this.identifier(p,name)!==undefined?{available:true}:{available:false,reason:`项目 ${version} 对应的官方版本层未定义方块 ${name}`};
  }
  async import(version:string,inputPath:string) {
    if(!VERSIONS.includes(version as any))throw new Error('不支持此目标版本');
    const source=await realpath(inputPath);let p=source;
    const namedVersion=basename(source).match(/^Minecraft_([\d.]+)\.apk$/i)?.[1];if(namedVersion&&namedVersion!==version)throw new Error(`资源文件标注版本 ${namedVersion}，不能登记为 ${version}`);
    const info=await stat(source),existing=this.registry.get(version);let extracted:string|undefined;
    if(info.isFile()){
      if(!/\.(apk|zip)$/i.test(source))throw new Error('请选择官方 APK/ZIP 或已解包目录');
      if(existing&&existing.source===source&&existing.sourceSize===info.size&&existing.sourceMtime===info.mtimeMs&&this.exists(existing))p=existing.path;
      else{
        const dest=join(this.data,'resources',version+'-'+randomUUID()); await mkdir(dest,{recursive:true});extracted=dest;
        try {await this.extract(source,dest);p=join(dest,'resource_packs');}
        catch(e){await rm(dest,{recursive:true,force:true});throw e;}
      }
    }else if(existsSync(join(source,'resource_packs')))p=join(source,'resource_packs');
    else if(basename(source)==='vanilla')p=resolve(source,'..');
    if(!existsSync(join(p,'vanilla/blocks.json'))||!existsSync(join(p,'vanilla/textures/terrain_texture.json'))){if(extracted)await rm(extracted,{recursive:true,force:true});throw new Error('未找到 vanilla/blocks.json 与 textures/terrain_texture.json');}
    for(const existing of this.registry.values())if(existing.version!==version&&await realpath(existing.path).catch(()=>existing.path)===await realpath(p))throw new Error(`此资源目录已登记为 ${existing.version}，不能冒充 ${version}`);
    const reg:Registration={version,path:p,source,importedAt:new Date().toISOString(),...(info.isFile()?{sourceSize:info.size,sourceMtime:info.mtimeMs}:{})};
    const old=this.registry.get(version);this.registry.set(version,reg);this.packs.clear();this.layerData.clear();this.definitions.clear();this.images.clear();this.imageBytes=0;
    try{await this.indexSource(reg);await this.load(version);await this.save();}catch(e){this.packs.clear();this.layerData.clear();if(old){this.registry.set(version,old);await this.indexSource(old);}else this.registry.delete(version);if(extracted)await rm(extracted,{recursive:true,force:true});throw e;}
    // Only remove superseded extraction directories owned by this service; user source folders stay untouched.
    if(old&&old.path!==p&&!this.registryHasPath(old.path)){
      const parent=resolve(old.path,'..'),ownedRoot=resolve(this.data,'resources');
      if(basename(old.path)==='resource_packs'&&resolve(parent,'..')===ownedRoot&&/^[\d.]+-[a-f0-9-]{36}$/.test(basename(parent)))await rm(parent,{recursive:true,force:true});
    }
    return {version,available:true,source,targets:VERSIONS.filter(target=>this.sourceFor(target)===reg)};
  }
  private registryHasPath(path:string){return [...this.registry.values()].some(registration=>registration.path===path);}
  private extract(file:string,dest:string):Promise<void>{
    return new Promise((resolvePromise,reject)=>yauzl.open(file,{lazyEntries:true},(err,zip)=>{
      if(err||!zip){reject(err);return;}let total=0,entries=0,closed=false;
      const fail=(e:unknown)=>{if(closed)return;closed=true;zip.close();reject(e);};
      zip.on('error',fail);zip.on('end',()=>{if(!closed){closed=true;resolvePromise();}});
      zip.on('entry',entry=>{
        const match=entry.fileName.match(/(?:^|\/)resource_packs\/(vanilla(?:_[\d.]+)?\/.*)$/);
        if(!match||!(/\.(json|png|tga)$/i.test(match[1]))){zip.readEntry();return;}
        if(entry.uncompressedSize>64*1024*1024||(total+=entry.uncompressedSize)>1024*1024*1024||++entries>50000){fail(new Error('资源包解压超过限制'));return;}
        const target=resolve(dest,'resource_packs',match[1]);
        if(!target.startsWith(resolve(dest)+sep)){fail(new Error('资源路径非法'));return;}
        mkdir(resolve(target,'..'),{recursive:true}).then(()=>zip.openReadStream(entry,(e,stream)=>{
          if(e||!stream){fail(e);return;}
          pipeline(stream,createWriteStream(target,{flags:'wx'})).then(()=>zip.readEntry(),fail);
        }),fail);
      });zip.readEntry();
    }));
  }
  private async json(file:string){const errors:ParseError[]=[];const result=parse(await readFile(file,'utf8'),errors,{allowTrailingComma:true});if(errors.length)throw new Error(`资源 JSON 无法解析: ${file}`);return result;}
  private layerJson(file:string){let data=this.layerData.get(file);if(!data){data=this.json(file);this.layerData.set(file,data);}return data;}
  private async load(version:string):Promise<Pack>{
    if(!VERSIONS.includes(version as any))throw new Error(`不支持目标版本 ${version}`);
    const registration=this.sourceFor(version);if(!registration)throw new Error(`缺少可覆盖项目 ${version} 的官方资源；可导入包含对应 vanilla 版本层的新版官方资源`);
    if(this.packs.get(version)?.registration===registration)return this.packs.get(version)!;
    const names=this.layouts.get(registration.path)!.layers.filter(layer=>compare(layer.minimum,version)<=0).map(layer=>layer.name);
    const layers=names.map(n=>join(registration.path,n)), blocks:Record<string,any>=Object.create(null),terrain:Record<string,any>=Object.create(null);
    for(const layer of layers){
      const bp=join(layer,'blocks.json'),tp=join(layer,'textures/terrain_texture.json');
      if(existsSync(bp)){const b=await this.layerJson(bp);for(const [name,entry] of Object.entries(b)){if(name==='format_version')continue;const short=name.replace(/^minecraft:/,''),normalized=LEGACY_RESOURCE_KEYS[short]||short,identifier=normalized.includes(':')?normalized:'minecraft:'+normalized;if(VANILLA_ID.test(identifier))blocks[identifier.slice('minecraft:'.length)]=entry;}}
      if(existsSync(tp))Object.assign(terrain,(await this.layerJson(tp)).texture_data||{});
    }
    if(!Object.keys(blocks).length)throw new Error('官方资源中没有方块定义');
    const p={registration,layers,blocks,terrain};this.packs.set(version,p);return p;
  }
  private variant(name:string,states:Record<string,any>):number {
    const wood=states.wood_type??states.old_log_type??states.old_leaf_type??states.new_log_type??states.new_leaf_type;
    if(wood!==undefined)return Math.max(0, (name==='log2'||name==='leaves2'?['acacia','dark_oak']:WOODS).indexOf(String(wood)));
    if(states.color!==undefined)return Math.max(0,COLORS.indexOf(String(states.color)));
    if(states.stone_type!==undefined)return Math.max(0,['stone','granite','granite_smooth','diorite','diorite_smooth','andesite','andesite_smooth'].indexOf(String(states.stone_type)));
    if(states.sand_type==='red')return 1;
    if(states.dirt_type==='coarse')return 1;
    if(states.stone_brick_type!==undefined)return Math.max(0,['default','mossy','cracked','chiseled'].indexOf(String(states.stone_brick_type)));
    return 0;
  }
  private texturePath(value:any,index:number):string|undefined {
    if(Array.isArray(value))return this.texturePath(value[index]??value[0],index);
    if(typeof value==='string')return value;
    if(value&&typeof value==='object')return this.texturePath(value.path??value.textures, index);
    return undefined;
  }
  private textureTint(value:any,index:number):string|undefined {
    if(Array.isArray(value))return this.textureTint(value[index]??value[0],index);
    const color=value?.overlay_color??value?.tint_color;
    return typeof color==='string'&&/^#[0-9a-f]{6}$/i.test(color)?color:undefined;
  }
  private locate(p:Pack,path:string):string|undefined {
    if(path.includes('..')||path.includes('\\')||path.startsWith('/'))return undefined;
    for(const layer of [...p.layers].reverse())for(const ext of /\.(png|tga)$/i.test(path)?['']:['.png','.tga']){
      const f=join(layer,path+ext);if(existsSync(f))return f;
    }
    return undefined;
  }
  async definition(version:string,name:string,states:Record<string,any>={}):Promise<BlockDefinition>{
    const availability=await this.availability(version,name);
    const info=this.versions().find(info=>info.version===version),provenance={resourceVersion:info?.resourceVersion||null,resourceMode:info?.resourceMode||'missing' as const};
    if(availability.available!==true)return {name,version,...provenance,available:availability.available,faces:{},source:info?.source||'',warning:availability.reason};
    if(name==='minecraft:air')return {name,version,...provenance,available:true,faces:{},source:info?.source||'Minecraft 内置空气方块',geometry:'empty',transparent:true};
    const p=await this.load(version),short=name.slice('minecraft:'.length),identifier=this.identifier(p,name)!;const b=p.blocks[identifier];
    const cache=version+'|'+p.registration.path+'|'+blockKey({name,states});if(this.definitions.has(cache))return this.definitions.get(cache)!;
    const faces:BlockDefinition['faces']={},faceTints:NonNullable<BlockDefinition['faceTints']>={}, texture=b?.textures, index=this.variant(short,states);
    for(const face of ['up','down','north','south','east','west'] as const){
      let reference=typeof texture==='string'?texture:texture?.[face]??texture?.side;
      if(!reference&&own(p.terrain,identifier))reference=identifier;
      let path=this.texturePath(p.terrain[reference]?.textures,index);
      // Bedrock grass-side TGA alpha is a biome tint mask, not transparency.
      // Use Mojang's supplied pre-tinted carried images for the fixed default-biome preview.
      let carried=false;
      if(['grass','grass_block'].includes(short)&&face!=='down'){
        const official=face==='up'?'textures/blocks/grass_carried':'textures/blocks/grass_side_carried';
        if(this.locate(p,official)){path=official;carried=true;}
      }
      const file=path?this.locate(p,path):undefined;
      if(file)faces[face]=`/api/textures/${p.registration.version}/${relative(p.registration.path,file).split(sep).map(encodeURIComponent).join('/')}`;
      const tint=this.textureTint(p.terrain[reference]?.textures,index);
      if(tint&&!carried)faceTints[face]=tint;
      // Grass top is grayscale; the official grass_side variant supplies its biome overlay color.
      if(face==='up'&&['grass','grass_block'].includes(short)&&!tint&&!carried){const grassTint=this.textureTint(p.terrain.grass_side?.textures,index);if(grassTint)faceTints[face]=grassTint;}
    }
    const geometry=/stairs/.test(short)?'stairs':/slab/.test(short)?'slab':/(wall_sign|standing_sign|_sign)$/.test(short)?'sign':/(_torch|^torch$)/.test(short)?'torch':/redstone_wire/.test(short)?'wire':'cube';
    const unsupported=/banner|chest|shulker|bed$/.test(short)&&Object.keys(faces).length<6;
    const result:BlockDefinition={name,version,...provenance,available:true,faces,faceTints,source:p.registration.source,geometry,transparent:/glass|leaves|water|ice|torch|sign|wire/.test(short),...((Object.keys(faces).length!==6||unsupported)?{warning:'官方资源没有可解析的完整方块表面；预览中跳过，导出不受影响'}:{})};
    this.definitions.set(cache,result);return result;
  }
  async search(version:string,q='',offset=0,limit=120,exclude:ReadonlySet<string>=new Set()){
    const p=await this.load(version), names=Object.keys(p.blocks).filter(n=>n!=='air'&&!exclude.has('minecraft:'+n)&&n.toLowerCase().includes(q.toLowerCase())).sort();
    const blocks=await Promise.all(names.slice(offset,offset+limit).map(n=>this.definition(version,'minecraft:'+n)));
    return {version,resourceVersion:p.registration.version,resourceMode:p.registration.version===version?'exact':'shared',blocks,total:names.length,offset,limit};
  }
  async preview(project:import('./types.js').Project){
    const definitions:Record<string,BlockDefinition>={},missing:string[]=[];
    for(const block of project.blocks){const key=blockKey(block);if(definitions[key])continue;
      try{const d=await this.definition(project.version,block.name,block.states);definitions[key]=d;if(d.warning)missing.push(block.name);}
      catch{definitions[key]={name:block.name,version:project.version,available:null,faces:{},source:'',warning:'缺少此版本官方资源'};missing.push(block.name);}}
    return {project,definitions,missing:[...new Set(missing)]};
  }
  async texture(version:string,path:string){
    if(path.includes('..')||path.includes('\\')||!/^vanilla(?:_[\d.]+)?\/textures\/.+\.(png|tga)$/i.test(path))throw new Error('官方材质路径必须包含来源层与文件扩展名');
    const registration=this.registry.get(version);if(!registration||!this.exists(registration))throw new Error('官方材质来源不存在');
    const file=join(registration.path,path);
    const actual=await realpath(file);if(!actual.startsWith(await realpath(registration.path)+sep))throw new Error('资源文件越出已注册目录');
    if(this.images.has(actual))return this.images.get(actual)!;
    const data=await readFile(actual),png=/\.tga$/i.test(actual)?tgaToPng(data):data;
    if(this.imageBytes+png.length>64*1024*1024){this.images.clear();this.imageBytes=0;}
    this.images.set(actual,png);this.imageBytes+=png.length;return png;
  }
}
