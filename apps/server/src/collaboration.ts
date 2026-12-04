import { mkdir,readFile,writeFile,rename,readdir,rm,stat } from 'node:fs/promises';
import { join,basename,extname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Engine } from './engine.js';
import type { Project,Vec3 } from './types.js';

export interface Annotation {id:string;kind:'block'|'region';from:Vec3;to:Vec3;text:string;createdAt:string}
export interface Asset {id:string;name:string;description:string;scope:'project'|'global';projectId?:string;tags:string[];version:string;blockCount:number;entityCount:number;size:Vec3;createdAt:string}
export interface Reference {id:string;projectId:string;name:string;mime:string;createdAt:string;url:string}
function safeId(id:string){if(!/^[a-f0-9-]{36}$/.test(id))throw new Error('无效 ID');return id;}
export class CollaborationData {
  constructor(private data:string,private engine:Engine){}
  async init(){for(const d of ['assets','references'])await mkdir(join(this.data,d),{recursive:true});}
  annotations(project:Project){return {markers:(project.metadata.annotations||[]) as Annotation[]};}
  annotate(project:Project,args:Record<string,any>){
    let markers=this.annotations(project).markers;
    if(args.action==='add'){
      if(!args.from||!args.kind)throw new Error('添加标记需要 kind 和 from');
      if(markers.length>=2000)throw new Error('项目最多保留 2000 个标记');
      const a=args.from as Vec3,b=(args.kind==='block'?a:args.to||a) as Vec3;
      markers=[...markers,{id:randomUUID(),kind:args.kind,from:a.map((n,i)=>Math.min(n,b[i])) as Vec3,to:a.map((n,i)=>Math.max(n,b[i])) as Vec3,text:args.text||'',createdAt:new Date().toISOString()}];
    }else if(args.action==='remove'){if(!args.id)throw new Error('移除标记需要 id');markers=markers.filter(m=>m.id!==args.id);}
    else if(args.action==='clear')markers=[];
    project.metadata.annotations=markers;return {markers};
  }
  async assets(scope:'project'|'global',projectId?:string){
    if(scope==='project'&&!projectId)throw new Error('项目资产库需要 projectId');
    const assets:Asset[]=[];for(const f of await readdir(join(this.data,'assets'))){if(!f.endsWith('.json'))continue;const a:Asset=JSON.parse(await readFile(join(this.data,'assets',f),'utf8'));if(a.scope===scope&&(scope==='global'||a.projectId===projectId))assets.push(a);}
    return {assets:assets.sort((a,b)=>b.createdAt.localeCompare(a.createdAt))};
  }
  async saveAsset(project:Project,args:Record<string,any>){
    if(!args.name)throw new Error('保存资产需要 name');
    const exported=(await this.engine.call('export_structure',project,{from:args.from,to:args.to,includeEntities:args.includeEntities,includeAir:true})).result;
    const id=randomUUID(),asset:Asset={id,name:args.name,description:args.description||'',scope:args.scope,projectId:args.scope==='project'?project.id:undefined,tags:args.tags||[],version:project.version,blockCount:exported.blockCount,entityCount:args.includeEntities?project.entities.length:0,size:exported.size,createdAt:new Date().toISOString()};
    await writeFile(join(this.data,'assets',id+'.mcstructure'),Buffer.from(exported.base64,'base64'));await writeFile(join(this.data,'assets',id+'.json'),JSON.stringify(asset));return {asset};
  }
  async asset(id:string):Promise<Asset>{return JSON.parse(await readFile(join(this.data,'assets',safeId(id)+'.json'),'utf8'));}
  async removeAsset(id:string,projectId?:string){const a=await this.asset(id);if(a.scope==='project'&&a.projectId!==projectId)throw new Error('资产属于其他项目');await rm(join(this.data,'assets',id+'.json'));await rm(join(this.data,'assets',id+'.mcstructure'));return {removed:true,id};}
  async instantiate(project:Project,args:Record<string,any>){
    if(!args.id||!args.origin)throw new Error('复用资产需要 id 和 origin');const asset=await this.asset(args.id);
    if(asset.scope==='project'&&asset.projectId!==project.id)throw new Error('其他项目的资产需先保存到全局库');
    if(asset.version!==project.version)throw new Error(`资产目标版本 ${asset.version} 与项目 ${project.version} 不一致；请显式导入并验证后重新入库`);
    const base64=(await readFile(join(this.data,'assets',asset.id+'.mcstructure'))).toString('base64');
    let staged:Project={...project,id:randomUUID(),blocks:[],entities:[],metadata:{}};
    staged=(await this.engine.call('import_structure',staged,{base64,origin:[0,0,0],includeEntities:args.includeEntities})).project!;
    let size=[...asset.size] as Vec3;
    const region=()=>({from:[0,0,0],to:size.map(n=>n-1)});
    if(args.mirror){staged=(await this.engine.call('region_mirror',staged,{...region(),axis:args.mirror})).project!;const axis={x:0,y:1,z:2}[args.mirror as 'x'|'y'|'z'];for(const e of staged.entities)e.pos[axis]=size[axis]-e.pos[axis];}
    const rotation=Number(args.rotation||0);
    if(rotation){staged=(await this.engine.call('region_rotate',staged,{...region(),degrees:rotation})).project!;for(let turn=0;turn<rotation/90;turn++){for(const e of staged.entities){const x=e.pos[0];e.pos[0]=size[2]-e.pos[2];e.pos[2]=x;}size=[size[2],size[1],size[0]];}}
    // Export the full asset bounds to preserve deliberate air inside a reused module.
    const rotated=(await this.engine.call('export_structure',staged,{...region(),includeAir:true,includeEntities:args.includeEntities})).result;
    const response=await this.engine.call('import_structure',project,{base64:rotated.base64,origin:args.origin,includeEntities:args.includeEntities});
    return {project:response.project!,result:{assetId:asset.id,name:asset.name,origin:args.origin,size,blockCount:asset.blockCount,warnings:asset.entityCount&&args.includeEntities?['复用实体前必须在对话中获得用户明确授权。']:[]}};
  }
  async references(projectId:string){const refs:Reference[]=[];for(const f of await readdir(join(this.data,'references'))){if(!f.endsWith('.json'))continue;const r:Reference=JSON.parse(await readFile(join(this.data,'references',f),'utf8'));if(r.projectId===projectId)refs.push(r);}return {references:refs.sort((a,b)=>a.createdAt.localeCompare(b.createdAt))};}
  async addReference(projectId:string,name:string,bytes:Buffer,mime?:string){
    if(bytes.length>10*1024*1024)throw new Error('参考图最多 10 MiB');
    const detected=bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))?'image/png':bytes[0]===255&&bytes[1]===216?'image/jpeg':bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP'?'image/webp':null;
    if(!detected||mime&&detected!==mime)throw new Error('参考图必须是有效 PNG/JPEG/WebP，类型必须匹配');
    if((await this.references(projectId)).references.length>=30)throw new Error('每项目最多 30 张参考图');
    const id=randomUUID(),r:Reference={id,projectId,name:name.slice(0,100)||'参考图',mime:detected,createdAt:new Date().toISOString(),url:'/api/reference-image/'+id};
    await writeFile(join(this.data,'references',id+'.img'),bytes);await writeFile(join(this.data,'references',id+'.json'),JSON.stringify(r));return {reference:r};
  }
  async referenceFromPath(projectId:string,path:string,name?:string){const info=await stat(path);if(info.size>10*1024*1024||!info.isFile())throw new Error('参考图文件无效或超过 10 MiB');return this.addReference(projectId,name||basename(path),await readFile(path));}
  async removeReference(projectId:string,id:string){const r:Reference=JSON.parse(await readFile(join(this.data,'references',safeId(id)+'.json'),'utf8'));if(r.projectId!==projectId)throw new Error('参考图属于其他项目');await rm(join(this.data,'references',id+'.json'));await rm(join(this.data,'references',id+'.img'));return {removed:true,id};}
  async reference(id:string){const r:Reference=JSON.parse(await readFile(join(this.data,'references',safeId(id)+'.json'),'utf8'));return {meta:r,bytes:await readFile(join(this.data,'references',id+'.img'))};}
}
