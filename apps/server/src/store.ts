import { mkdir,readFile,writeFile,rename,readdir,rm,stat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { gzipSync,gunzipSync } from 'node:zlib';
import { existsSync } from 'node:fs';
import {targetInfo,type Project} from './types.js';

export class ProjectStore {
  private summaries=new Map<string,{stamp:string;value:ReturnType<ProjectStore['summary']>}>();
  private summary(p:Project){return {id:p.id,name:p.name,version:p.version,...targetInfo(p.version),createdAt:p.createdAt,updatedAt:p.updatedAt,blockCount:p.blocks.length,entityCount:p.entities.length};}
  constructor(readonly data:string){}
  async init(){for(const d of ['projects','history','exports','checkpoints'])await mkdir(join(this.data,d),{recursive:true});}
  private checkId(id:string){if(!/^[\da-f-]{36}$/.test(id))throw new Error('Invalid project ID');}
  private path(id:string){this.checkId(id);return join(this.data,'projects',id+'.json');}
  async list(){
    const files=(await readdir(join(this.data,'projects'))).filter(f=>f.endsWith('.json')),values=[];
    for(const file of files){const path=join(this.data,'projects',file),info=await stat(path),stamp=info.mtimeMs+':'+info.size;let cached=this.summaries.get(file);
      if(!cached||cached.stamp!==stamp){cached={stamp,value:this.summary(JSON.parse(await readFile(path,'utf8')))};this.summaries.set(file,cached);}values.push(cached.value);
    }
    for(const key of this.summaries.keys())if(!files.includes(key))this.summaries.delete(key);
    return values.sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));
  }
  async create(name:string,version:string){const now=new Date().toISOString(),p:Project={id:randomUUID(),name,version,createdAt:now,updatedAt:now,blocks:[],entities:[],metadata:{}};await this.save(p);return p;}
  async get(id:string):Promise<Project>{try{return JSON.parse(await readFile(this.path(id),'utf8'));}catch(e:any){if(e.code==='ENOENT')throw new Error('Project not found');throw e;}}
  async save(p:Project){p.updatedAt=new Date(Math.max(Date.now(),(Date.parse(p.updatedAt)||0)+1,(Date.parse(this.summaries.get(p.id+'.json')?.value.updatedAt||'')||0)+1)).toISOString();const path=this.path(p.id),temp=path+'.tmp-'+randomUUID();await writeFile(temp,JSON.stringify(p));await rename(temp,path);const info=await stat(path);this.summaries.set(p.id+'.json',{stamp:info.mtimeMs+':'+info.size,value:this.summary(p)});}
  async remove(id:string){await rm(this.path(id));await rm(join(this.data,'history',id),{recursive:true,force:true});}
  private async history(id:string):Promise<{undo:string[];redo:string[]}>{const p=join(this.data,'history',id,'index.json');if(existsSync(p))return JSON.parse(await readFile(p,'utf8'));return {undo:[],redo:[]};}
  private async index(id:string,h:{undo:string[];redo:string[]}){const p=join(this.data,'history',id,'index.json');await writeFile(p+'.tmp',JSON.stringify(h));await rename(p+'.tmp',p);}
  private async snapshot(p:Project){const dir=join(this.data,'history',p.id);await mkdir(dir,{recursive:true});const name=randomUUID()+'.json.gz';await writeFile(join(dir,name),gzipSync(JSON.stringify(p),{level:1}));return name;}
  async commit(before:Project,after:Project){const h=await this.history(before.id);const snapshot=await this.snapshot(before);h.undo.push(snapshot);const remove=h.redo.splice(0);while(h.undo.length>20)remove.push(h.undo.shift()!);await this.save(after);await this.index(before.id,h);for(const f of remove)await rm(join(this.data,'history',before.id,f),{force:true});}
  async restore(current:Project,direction:'undo'|'redo'){const h=await this.history(current.id),stack=h[direction],name=stack.at(-1);if(!name)throw new Error(direction==='undo'?'No edit to undo':'No edit to redo');const restored:Project=JSON.parse(gunzipSync(await readFile(join(this.data,'history',current.id,name))).toString());
    const reverse=direction==='undo'?'redo':'undo';h[reverse].push(await this.snapshot(current));stack.pop();await this.save(restored);await this.index(current.id,h);await rm(join(this.data,'history',current.id,name));return restored;}
  async checkpoint(p:Project,label:string){const path=join(this.data,'checkpoints',p.id+'-'+Date.now()+'.json.gz');await writeFile(path,gzipSync(JSON.stringify({...p,metadata:{...p.metadata,checkpoint:label}})));return {path,label};}
}
export function commandUsesEntities(command:string):boolean {
  return /(?:^|\s)(?:summon|kill|tp|teleport|ride|event|replaceitem|damage|effect|give|clear|enchant|loot|spreadplayers|spawnpoint|xp|experience|gamemode|function|scriptevent)\b/i.test(command.replace(/^\//,''))||/(?:^|\s)structure\s+load\b/i.test(command)||/@[pares](?:\[|\b)/i.test(command)||/execute\s+(?:as|at|positioned as|rotated as|facing entity)/i.test(command);
}
export function requiresEntityPermission(value:unknown):boolean {
  if(!value||typeof value!=='object')return false;
  if(Array.isArray(value))return value.some(requiresEntityPermission);
  for(const [k,v] of Object.entries(value as Record<string,any>)){
    if(/^(SpawnData|SpawnPotentials|EntityTag|EntityData|EntityIdentifier|Occupants|Bees|mob_id)$/i.test(k))return true;
    if(k==='Command'&&typeof v?.value==='string'&&commandUsesEntities(v.value))return true;
    if(k==='name'&&typeof v==='string'&&/(spawn_egg|mob_spawner|bee_nest|beehive)$/.test(v))return true;
    if(requiresEntityPermission(v))return true;
  }return false;
}
