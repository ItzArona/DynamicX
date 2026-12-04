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

interface Registration { version:string; path:string; source:string; importedAt:string }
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
  private packs = new Map<string,Pack>();
  private definitions = new Map<string,BlockDefinition>();
  private images = new Map<string,Buffer>();
  private imageBytes=0;
  constructor(private root:string,private data:string) {}
  async init() {
    await mkdir(this.data,{recursive:true});
    const saved=join(this.data,'resources.json');
    if(existsSync(saved)) for(const r of JSON.parse(await readFile(saved,'utf8'))) this.registry.set(r.version,r);
    const defaultRoot=process.env.MCBUILD_RESOURCES || join(this.root,'MinecraftBE-Resources');
    if(!this.registry.has(LATEST_VERSION)&&existsSync(join(defaultRoot,'resource_packs/vanilla/blocks.json')))
      this.registry.set(LATEST_VERSION,{version:LATEST_VERSION,path:join(defaultRoot,'resource_packs'),source:join(defaultRoot,`Minecraft_${LATEST_VERSION}.apk`),importedAt:new Date().toISOString()});
    for(const v of VERSIONS) {
      if(this.registry.has(v))continue;
      const candidate=join(defaultRoot,`Minecraft_${v}.apk`);
      if(existsSync(candidate)) await this.import(v,candidate);
    }
    await this.save();
  }
  private async save(){await writeFile(join(this.data,'resources.json.tmp'),JSON.stringify([...this.registry.values()],null,2));await rename(join(this.data,'resources.json.tmp'),join(this.data,'resources.json'));}
  versions(){return VERSIONS.map(version=>{const registration=this.registry.get(version),available=!!registration&&existsSync(join(registration.path,'vanilla/blocks.json'))&&existsSync(join(registration.path,'vanilla/textures/terrain_texture.json'));return {version,recommended:version===LATEST_VERSION,available,source:registration?.source||null,note:available?'使用本机提供的此版本官方资源':'请导入此版本的官方 APK 或已解包 resource_packs 目录；不会使用其他版本替代'};});}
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
    return this.identifier(p,name)!==undefined?{available:true}:{available:false,reason:`${version} 官方资源未定义方块 ${name}`};
  }
  async import(version:string,inputPath:string) {
    if(!VERSIONS.includes(version as any))throw new Error('不支持此目标版本');
    const source=await realpath(inputPath);let p=source;
    const namedVersion=basename(source).match(/^Minecraft_([\d.]+)\.apk$/i)?.[1];if(namedVersion&&namedVersion!==version)throw new Error(`资源文件标注版本 ${namedVersion}，不能登记为 ${version}`);
    const info=await stat(source);
    if(info.isFile()){
      if(!/\.(apk|zip)$/i.test(source))throw new Error('请选择官方 APK/ZIP 或已解包目录');
      const dest=join(this.data,'resources',version+'-'+randomUUID()); await mkdir(dest,{recursive:true});
      try {await this.extract(source,dest);p=join(dest,'resource_packs');}
      catch(e){await rm(dest,{recursive:true,force:true});throw e;}
    }else if(existsSync(join(source,'resource_packs')))p=join(source,'resource_packs');
    else if(basename(source)==='vanilla')p=resolve(source,'..');
    if(!existsSync(join(p,'vanilla/blocks.json'))||!existsSync(join(p,'vanilla/textures/terrain_texture.json')))throw new Error('未找到 vanilla/blocks.json 与 textures/terrain_texture.json');
    for(const existing of this.registry.values())if(existing.version!==version&&await realpath(existing.path).catch(()=>existing.path)===await realpath(p))throw new Error(`此资源目录已登记为 ${existing.version}，不能冒充 ${version}`);
    const reg={version,path:p,source,importedAt:new Date().toISOString()};
    const old=this.registry.get(version);this.registry.set(version,reg);this.packs.delete(version);this.definitions.clear();this.images.clear();this.imageBytes=0;
    try{await this.load(version);await this.save();}catch(e){this.packs.delete(version);if(old)this.registry.set(version,old);else this.registry.delete(version);throw e;}
    return {version,available:true,source};
  }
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
  private async load(version:string):Promise<Pack>{
    if(!VERSIONS.includes(version as any))throw new Error(`不支持目标版本 ${version}`);
    const registration=this.registry.get(version);if(!registration||!existsSync(join(registration.path,'vanilla/blocks.json'))||!existsSync(join(registration.path,'vanilla/textures/terrain_texture.json')))throw new Error(`缺少 ${version} 官方资源，请导入对应 APK`);
    if(this.packs.has(version))return this.packs.get(version)!;
    const names=(await readdir(registration.path)).filter(n=>/^vanilla(?:_[\d.]+)?$/.test(n)&&compare(n,version)<=0).sort(compare);
    const layers=names.map(n=>join(registration.path,n)), blocks:Record<string,any>=Object.create(null),terrain:Record<string,any>=Object.create(null);
    for(const layer of layers){
      const bp=join(layer,'blocks.json'),tp=join(layer,'textures/terrain_texture.json');
      if(existsSync(bp)){const b=await this.json(bp);for(const [name,entry] of Object.entries(b)){if(name==='format_version')continue;const short=name.replace(/^minecraft:/,''),normalized=LEGACY_RESOURCE_KEYS[short]||short,identifier=normalized.includes(':')?normalized:'minecraft:'+normalized;if(VANILLA_ID.test(identifier))blocks[identifier.slice('minecraft:'.length)]=entry;}}
      if(existsSync(tp))Object.assign(terrain,(await this.json(tp)).texture_data||{});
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
    const cache=version+'|'+blockKey({name,states});
    const availability=await this.availability(version,name);
    if(availability.available!==true)return {name,version,available:availability.available,faces:{},source:this.registry.get(version)?.source||'',warning:availability.reason};
    if(name==='minecraft:air')return {name,version,available:true,faces:{},source:this.registry.get(version)?.source||'Minecraft 内置空气方块',geometry:'empty',transparent:true};
    if(this.definitions.has(cache))return this.definitions.get(cache)!;
    const p=await this.load(version),short=name.slice('minecraft:'.length),identifier=this.identifier(p,name)!;const b=p.blocks[identifier];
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
      if(path&&this.locate(p,path))faces[face]=`/api/textures/${version}/${path}`;
      const tint=this.textureTint(p.terrain[reference]?.textures,index);
      if(tint&&!carried)faceTints[face]=tint;
      // Grass top is grayscale; the official grass_side variant supplies its biome overlay color.
      if(face==='up'&&['grass','grass_block'].includes(short)&&!tint&&!carried){const grassTint=this.textureTint(p.terrain.grass_side?.textures,index);if(grassTint)faceTints[face]=grassTint;}
    }
    const geometry=/stairs/.test(short)?'stairs':/slab/.test(short)?'slab':/(wall_sign|standing_sign|_sign)$/.test(short)?'sign':/(_torch|^torch$)/.test(short)?'torch':/redstone_wire/.test(short)?'wire':'cube';
    const unsupported=/banner|chest|shulker|bed$/.test(short)&&Object.keys(faces).length<6;
    const result:BlockDefinition={name,version,available:true,faces,faceTints,source:p.registration.source,geometry,transparent:/glass|leaves|water|ice|torch|sign|wire/.test(short),...((Object.keys(faces).length!==6||unsupported)?{warning:'官方资源没有可解析的完整方块表面；预览中跳过，导出不受影响'}:{})};
    this.definitions.set(cache,result);return result;
  }
  async search(version:string,q='',offset=0,limit=120,exclude:ReadonlySet<string>=new Set()){
    const p=await this.load(version), names=Object.keys(p.blocks).filter(n=>n!=='air'&&!exclude.has('minecraft:'+n)&&n.toLowerCase().includes(q.toLowerCase())).sort();
    const blocks=await Promise.all(names.slice(offset,offset+limit).map(n=>this.definition(version,'minecraft:'+n)));
    return {version,blocks,total:names.length,offset,limit};
  }
  async preview(project:import('./types.js').Project){
    const definitions:Record<string,BlockDefinition>={},missing:string[]=[];
    for(const block of project.blocks){const key=blockKey(block);if(definitions[key])continue;
      try{const d=await this.definition(project.version,block.name,block.states);definitions[key]=d;if(d.warning)missing.push(block.name);}
      catch{definitions[key]={name:block.name,version:project.version,available:null,faces:{},source:'',warning:'缺少此版本官方资源'};missing.push(block.name);}}
    return {project,definitions,missing:[...new Set(missing)]};
  }
  async texture(version:string,path:string){
    const key=version+'/'+path;if(this.images.has(key))return this.images.get(key)!;
    const pack=await this.load(version),file=this.locate(pack,path);if(!file)throw new Error('官方材质文件不存在');
    const actual=await realpath(file);if(!actual.startsWith(await realpath(pack.registration.path)+sep))throw new Error('资源文件越出已注册目录');
    const data=await readFile(file),png=file.endsWith('.tga')?tgaToPng(data):data;
    if(this.imageBytes+png.length>64*1024*1024){this.images.clear();this.imageBytes=0;}
    this.images.set(key,png);this.imageBytes+=png.length;return png;
  }
}
