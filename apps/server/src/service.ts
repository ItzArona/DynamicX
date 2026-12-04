import { EventEmitter } from 'node:events';
import { writeFile,readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { catalog,toolsByName } from './catalog.js';
import { Engine } from './engine.js';
import { ProjectStore } from './store.js';
import { Resources } from './resources.js';
import { dryRun } from './dry-run.js';
import { exportWorld,tag } from './world.js';
import { blockKey,keyOf,LATEST_VERSION,type Project,type Vec3 } from './types.js';
import { CollaborationData } from './collaboration.js';
import { Addons } from './addons.js';
import { applicationVersion, embedded } from './runtime.js';

export class Service extends EventEmitter {
  readonly engine:Engine;
  readonly store:ProjectStore;
  readonly resources:Resources;
  readonly collaboration:CollaborationData;
  readonly addons:Addons;
  readonly sessionToken=randomUUID()+randomUUID();
  private runs=new Map<string,ReturnType<typeof dryRun>>();
  private queue:Promise<unknown>=Promise.resolve();
  engineReady=false;
  constructor(readonly root:string,readonly data:string,readonly port:number){super();this.engine=new Engine(root);this.store=new ProjectStore(data);this.resources=new Resources(root,data);this.collaboration=new CollaborationData(data,this.engine);this.addons=new Addons(data);}
  async init(){await this.store.init();await this.resources.init();await this.collaboration.init();await this.addons.init();try{await this.engine.call('ping');this.engineReady=true;}catch(e){process.stderr.write((e as Error).message+'\n');}}
  status(projectId?:string){return {name:'dynamicx',version:applicationVersion,root:this.root,data:this.data,embedded,engineReady:this.engineReady,recommendedVersion:LATEST_VERSION,versionPolicy:'latest-unless-explicit',versions:this.resources.versions(),resources:this.resources.sources(),tools:catalog.map(({name,description,group,readOnly})=>({name,description,group,readOnly})),entityPolicy:{mode:'prompt',warning:'使用实体前，LLM 必须在对话中获得用户明确授权。无技术门禁。'},limits:{maxBlocks:1_000_000,maxVolume:4_000_000,maxHistory:20},dryRun:{fidelity:'subset',authoritative:false}};}
  call(name:string,args:unknown):Promise<any>{const action=()=>this.dispatch(name,args);const result=this.queue.then(action,action);this.queue=result.catch(()=>{});return result;}
  private async dispatch(name:string,input:unknown){
    const tool=toolsByName.get(name);if(!tool)throw new Error('未知工具 '+name);
    const parsed=tool.schema.safeParse(input);if(!parsed.success)throw new Error('参数错误: '+parsed.error.issues.map(e=>e.path.join('.')+': '+e.message).join('; '));
    const args=parsed.data as Record<string,any>,projectId=args.projectId;
    if(name==='project_list')return {result:await this.store.list()};
    if(name==='project_create'){const p=await this.store.create(args.name,args.version);this.emit('change',{type:'project',projectId:p.id});return {result:p,project:p,versionInfo:this.versionInfo(p)};}
    if(name==='resource_versions')return {result:this.resources.versions()};
    if(name==='resource_import'){const r=await this.resources.import(args.version,args.path);this.emit('change',{type:'resources'});return {result:r};}
    if(name==='resource_search')return {result:await this.searchResources(args.version,args.q,args.offset,args.limit,projectId)};
    if(name==='resource_block'){const p=projectId?await this.store.get(projectId):undefined;return {result:p?await this.definition(p,args.name,args.states):await this.resources.definition(args.version,args.name,args.states)};}
    if(name==='asset_library'&&args.action==='list')return {result:await this.collaboration.assets(args.scope,projectId)};
    if(name==='asset_library'&&args.action==='remove'){if(!args.id)throw new Error('移除资产需要 id');const result=await this.collaboration.removeAsset(args.id,projectId);this.emit('change',{type:'assets',projectId});return {result};}
    const project=await this.store.get(projectId);
    if(name==='project_open')return {result:project,project};
    if(name==='project_save'){const before=structuredClone(project);if(args.name)project.name=args.name;await this.store.commit(before,project);this.changed(project);return {result:{saved:true},project};}
    if(name==='project_delete'){await this.store.remove(projectId);this.emit('change',{type:'deleted',projectId});return {result:{deleted:true}};}
    if(name==='project_checkpoint')return {result:await this.store.checkpoint(project,args.label)};
    if(name==='project_undo'||name==='project_redo'){const p=await this.store.restore(project,name==='project_undo'?'undo':'redo');this.changed(p);return {result:{restored:true},project:p};}
    if(name==='annotation'){const before=structuredClone(project),result=this.collaboration.annotate(project,args);if(args.action!=='list'){await this.store.commit(before,project);this.changed(project);}return {result,project};}
    if(name==='asset_library'){
      if(args.action==='save'){const result=await this.collaboration.saveAsset(project,args);this.emit('change',{type:'assets',projectId});return {result};}
      if(args.action==='instantiate'){const response=await this.collaboration.instantiate(project,args);await this.assertNewBlocksAvailable(project,response.project);await this.store.commit(project,response.project);this.changed(response.project);return response;}
    }
    if(name==='addon_manage'){
      if(args.action==='list')return {result:await this.addons.list(project)};
      const before=structuredClone(project);let result;
      if(args.action==='import'){if(!args.path)throw new Error('导入 Addon 需要 path');const addon=await this.addons.import(args.path);await this.addons.setEnabled(project,addon.id,true);result={addon};}
      else{if(!args.id)throw new Error('操作 Addon 需要 id');result=args.action==='remove'?await this.addons.remove(project,args.id):await this.addons.setEnabled(project,args.id,args.action==='enable');}
      await this.store.commit(before,project);this.changed(project);return {result,project};
    }
    if(name==='reference_image'){
      if(args.action==='list')return {result:await this.collaboration.references(projectId)};
      if(args.action==='read'){if(!args.id)throw new Error('读取参考图需要 id');const ref=await this.collaboration.reference(args.id);if(ref.meta.projectId!==projectId)throw new Error('参考图属于其他项目');return {result:{reference:ref.meta,base64:ref.bytes.toString('base64'),mime:ref.meta.mime}};}
      let result;if(args.action==='add'){if(!args.path)throw new Error('添加参考图需要 path');result=await this.collaboration.referenceFromPath(projectId,args.path,args.name);}else{if(!args.id)throw new Error('移除参考图需要 id');result=await this.collaboration.removeReference(projectId,args.id);}
      this.emit('change',{type:'references',projectId});return {result};
    }
    if(name==='project_context'){return {result:{project:{id:project.id,name:project.name,version:project.version,updatedAt:project.updatedAt},versionInfo:this.versionInfo(project),stats:(await this.engine.call('project_stats',project)).result,...this.collaboration.annotations(project),projectAssets:(await this.collaboration.assets('project',projectId)).assets,globalAssets:(await this.collaboration.assets('global')).assets,...await this.addons.list(project),...await this.collaboration.references(projectId)}};}
    if(name==='project_preview'){const {missing}=await this.preview(project);return {result:{url:`http://127.0.0.1:${this.port}/?project=${projectId}`,missing,blockCount:project.blocks.length}};}
    if(name==='dry_run'){
      const run=dryRun(project,args as any);this.runs.set(run.runId,run);while(this.runs.size>20)this.runs.delete(this.runs.keys().next().value!);return {result:run};
    }
    if(name==='dry_run_inspect'){const run=this.runs.get(args.runId);if(!run||run.projectId!==projectId)throw new Error('模拟记录不存在、已过期或属于其他项目');return {result:run};}
    if(name==='command_set'){
      const block={name:'minecraft:'+(args.mode==='repeat'?'repeating_':args.mode==='chain'?'chain_':'')+'command_block',states:{facing_direction:args.facing,conditional_bit:args.conditional},nbt:{id:tag('string','CommandBlock'),Command:tag('string',args.command),CustomName:tag('string',''),auto:tag('byte',Number(args.alwaysActive)),TrackOutput:tag('byte',1),TickDelay:tag('int',args.tickDelay),ExecuteOnFirstTick:tag('byte',0),powered:tag('byte',0),conditionMet:tag('byte',0),SuccessCount:tag('int',0),Version:tag('int',1)}};
      return this.edit(project,'block_set',{pos:args.pos,block});
    }
    if(name==='export_structure'||name==='export_world'){
      const valid=await this.engine.call('project_validate',project,{});if(valid.result?.valid===false)throw new Error('项目校验失败，先运行 project_validate');
      await this.assertNamesAvailable(project,project.blocks.map(block=>block.name));
      const min=[Infinity,Infinity,Infinity],max=[-Infinity,-Infinity,-Infinity];
      for(const block of project.blocks)for(let i=0;i<3;i++){min[i]=Math.min(min[i],block.pos[i]);max[i]=Math.max(max[i],block.pos[i]);}
      const volume=project.blocks.length?min.reduce((n,v,i)=>n*(max[i]-v+1),1):1;
      // The world database is sparse. A dense optional structure backup must not limit its extent.
      const structure=name==='export_world'&&volume>4_000_000?null:await this.engine.call('export_structure',project,args);
      let bytes=structure?Buffer.from(structure.result.base64,'base64'):Buffer.alloc(0),extra:Record<string,any>={size:structure?.result.size,blockCount:project.blocks.length};
      if(name==='export_world'){
        const spawn=args.spawn||this.spawnPoint(project);
        if(spawn[1]<-64||spawn[1]>319)throw new Error('世界出生点高度必须在 -64..319');
        const level=await this.engine.call('export_level',project,{name:project.name,spawn});
        const world=exportWorld(project,Buffer.from(level.result.base64,'base64'),structure?bytes:null,args.includeEntities,await this.addons.exportedFiles(project));bytes=world.bytes;extra={chunkCount:world.chunkCount,recordCount:world.recordCount,notes:world.notes,spawn};
      }
      const extension=name==='export_world'?'mcworld':'mcstructure',id=randomUUID(),filename=project.name.replace(/[^\p{L}\p{N}_.-]/gu,'_')+'.'+extension;
      await writeFile(join(this.data,'exports',id+'.'+extension),bytes);await writeFile(join(this.data,'exports',id+'.json'),JSON.stringify({filename,extension}));
      return {result:{downloadUrl:'/api/download/'+id,absoluteUrl:`http://127.0.0.1:${this.port}/api/download/${id}`,filename,path:join(this.data,'exports',id+'.'+extension),bytes:bytes.length,...extra}};
    }
    if(name==='project_validate'){
      const result=(await this.engine.call(name,project,{})).result;
      const {missing}=await this.preview(project),availability=await this.checkNames(project,project.blocks.map(block=>block.name));
      return {result:{...result,structuralValid:result.valid,valid:result.valid&&availability.unavailableBlocks.length===0&&availability.unknownBlocks.length===0,...availability,version:project.version,missingTextures:missing,resourceAvailable:this.versionInfo(project)?.available,versionValidation:'按项目版本从共享官方资源选择 vanilla 版本层，并结合兼容的已启用 Addon 检查 ID；材质目录不是完整方块状态注册表，状态与游戏行为仍需目标版本 Minecraft 验收。'}};
    }
    if(tool.readOnly)return {result:(await this.engine.call(name,project,args)).result};
    return this.edit(project,name,args);
  }
  private spawnPoint(project:Project):Vec3{
    if(!project.blocks.length)return [0,4,0];const first=project.blocks[0].pos,x=first[0],z=first[2];let maxY=-64;for(const b of project.blocks)if(b.pos[0]===x&&b.pos[2]===z)maxY=Math.max(maxY,b.pos[1]);return [x,Math.min(319,maxY+2),z];
  }
  private changed(p:Project){this.emit('change',{type:'project',projectId:p.id});}
  private versionInfo(project:Project){return this.resources.versions().find(v=>v.version===project.version);}
  private async availability(project:Project,name:string){
    const addon=await this.addons.availability(project,name);
    if(!addon)return this.resources.availability(project.version,name);
    if(!addon.available&&name.startsWith('minecraft:')){const vanilla=await this.resources.availability(project.version,name);if(vanilla.available===true)return vanilla;}
    return addon;
  }
  private async checkNames(project:Project,names:Iterable<string>){
    const unavailableBlocks:{name:string;reason?:string}[]=[],unknownBlocks:{name:string;reason?:string}[]=[];
    for(const name of new Set(names)){
      const status=await this.availability(project,name);
      if(status.available===false)unavailableBlocks.push({name,reason:status.reason});
      else if(status.available===null)unknownBlocks.push({name,reason:status.reason});
    }
    return {unavailableBlocks,unknownBlocks};
  }
  private async assertNamesAvailable(project:Project,names:Iterable<string>){
    const {unavailableBlocks,unknownBlocks}=await this.checkNames(project,names),failures=[...unavailableBlocks,...unknownBlocks];
    if(failures.length)throw new Error(`项目 ${project.version} 的方块不可用或尚无法确认：${failures.slice(0,12).map(b=>`${b.name} (${b.reason||'不在目标版本的可用目录中'})`).join('；')}${failures.length>12?`；另有 ${failures.length-12} 种`:''}。先用 resource_search {projectId} 查询可用方块；资源不足时用 resource_import 导入可覆盖目标版本的官方资源（可共享新版中的 vanilla 版本层）。`);
  }
  private async assertNewBlocksAvailable(before:Project,after:Project){
    const previous=new Map<string,string>();for(const block of before.blocks)previous.set(keyOf(block.pos),block.name);
    const names=new Set<string>();for(const block of after.blocks)if(previous.get(keyOf(block.pos))!==block.name)names.add(block.name);
    await this.assertNamesAvailable(after,names);
  }
  private async edit(before:Project,op:string,args:Record<string,any>){
    // Reject an unavailable input before an expensive geometry operation; inspect decoded imports
    // and region operations again before committing so failures cannot partially change a project.
    const names:string[]=[];if(args.block?.name)names.push(args.block.name);if(args.surface?.name)names.push(args.surface.name);if(args.blocks)for(const block of args.blocks)names.push(block.name);
    await this.assertNamesAvailable(before,names);
    const response=await this.engine.call(op,before,args);if(!response.project)throw new Error('引擎没有返回编辑后的项目');
    await this.assertNewBlocksAvailable(before,response.project);await this.store.commit(before,response.project);this.changed(response.project);return {result:response.result,project:response.project};
  }
  async definition(project:Project,name:string,states:Record<string,any>={}){
    const addon=await this.addons.definition(project,name,states);
    if(!addon)return this.resources.definition(project.version,name,states);
    if(addon.available===false&&name.startsWith('minecraft:')){const vanilla=await this.resources.definition(project.version,name,states);if(vanilla.available===true)return vanilla;}
    return addon;
  }
  async preview(project:Project){const definitions:Record<string,import('./types.js').BlockDefinition>={},missing=new Set<string>();for(const block of project.blocks){const key=blockKey(block);if(definitions[key])continue;try{definitions[key]=await this.definition(project,block.name,block.states);}catch(e){definitions[key]={name:block.name,version:project.version,available:null,faces:{},source:'',warning:(e as Error).message};}if(definitions[key].warning)missing.add(block.name);}return {project,definitions,missing:[...missing]};}
  async searchResources(version:string,q:string,offset:number,limit:number,projectId?:string){
    if(!projectId)return this.resources.search(version,q,offset,limit);
    const p=await this.store.get(projectId),custom=await this.addons.search(p,q);
    let base;try{base=await this.resources.search(p.version,q,Math.max(0,offset-custom.length),limit,new Set(custom.map(block=>block.name)));}catch(e){if(!custom.length)throw e;return {version:p.version,resourceVersion:null,resourceMode:'missing',blocks:custom.slice(offset,offset+limit),total:custom.length,offset,limit,warning:(e as Error).message};}
    return {version:p.version,resourceVersion:base.resourceVersion,resourceMode:base.resourceMode,blocks:[...custom.slice(offset,offset+limit),...base.blocks].slice(0,limit),total:base.total+custom.length,offset,limit};
  }
  async download(id:string){if(!/^[a-f0-9-]{36}$/.test(id))throw new Error('文件 ID 非法');const meta=JSON.parse(await readFile(join(this.data,'exports',id+'.json'),'utf8'));return {filename:meta.filename,bytes:await readFile(join(this.data,'exports',id+'.'+meta.extension))};}
  close(){this.engine.close();}
}
