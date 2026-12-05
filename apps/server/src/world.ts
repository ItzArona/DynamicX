import { zipSync,strToU8 } from 'fflate';
import { blockKey,type Block,type Entity,type Project,type Tag,type Vec3 } from './types.js';

const i32=(x:number)=>{const b=Buffer.alloc(4);b.writeInt32LE(x);return b;};
const u32=(x:number)=>{const b=Buffer.alloc(4);b.writeUInt32LE(x>>>0);return b;};
const i64=(x:bigint)=>{const b=Buffer.alloc(8);b.writeBigInt64LE(x);return b;};
const string=(x:string)=>{const s=Buffer.from(x),len=Buffer.alloc(2);if(s.length>65535)throw new Error('NBT string too long');len.writeUInt16LE(s.length);return Buffer.concat([len,s]);};
const tagIds:Record<string,number>={byte:1,short:2,int:3,long:4,float:5,double:6,byteArray:7,string:8,list:9,compound:10,intArray:11,longArray:12};
export function nbtRoot(value:Record<string,Tag>):Buffer{return Buffer.concat([Buffer.from([10,0,0]),payload({type:'compound',value})]);}
function payload(t:Tag,depth=0):Buffer{
  if(depth>64)throw new Error('NBT nesting too deep');
  const v=t.value;
  switch(t.type){
    case 'byte':{const b=Buffer.alloc(1);b.writeInt8(Number(v));return b;}
    case 'short':{const b=Buffer.alloc(2);b.writeInt16LE(Number(v));return b;}
    case 'int':return i32(v);
    case 'long':return i64(BigInt(v));
    case 'float':{const b=Buffer.alloc(4);b.writeFloatLE(v);return b;}
    case 'double':{const b=Buffer.alloc(8);b.writeDoubleLE(v);return b;}
    case 'string':return string(v);
    case 'compound':return Buffer.concat([...Object.entries(v as Record<string,Tag>).map(([k,t])=>{if(!tagIds[t.type])throw new Error('Unknown NBT type');return Buffer.concat([Buffer.from([tagIds[t.type]]),string(k),payload(t,depth+1)]);}),Buffer.from([0])]);
    case 'list':{const type=v[0]?.type;if(v.some((t:Tag)=>t.type!==type))throw new Error('NBT list must be homogeneous');return Buffer.concat([Buffer.from([type?tagIds[type]:0]),i32(v.length),...v.map((t:Tag)=>payload(t,depth+1))]);}
    case 'byteArray':return Buffer.concat([i32(v.length),Buffer.from(v)]);
    case 'intArray':return Buffer.concat([i32(v.length),...v.map(i32)]);
    case 'longArray':return Buffer.concat([i32(v.length),...v.map((x:string|number)=>i64(BigInt(x)))]);
    default:throw new Error('Unknown NBT type '+t.type);
  }
}
export const tag=(type:string,value:any):Tag=>({type,value});
// Block-state schema versions are independent of the release's version number.
// 1.20.10 (also 1.20.12 hotfix): PrismarineJS minecraft-data blockStates.json.
// Current schema: Bedrock Wiki mcstructure documentation, 1.21.60.33.
export const packedVersion=(version:string)=>version==='1.20.12.01'?18090528:18168865;
function paletteEntry(b:Pick<Block,'name'|'states'>,version:string){return nbtRoot({name:tag('string',b.name),states:tag('compound',Object.fromEntries(Object.entries(b.states).map(([k,v])=>[k,tag(typeof v==='boolean'?'byte':typeof v==='number'?'int':'string',typeof v==='boolean'?Number(v):v)]))),version:tag('int',packedVersion(version))});}
export function subchunk(blocks:Block[],sy:number,version:string){
  const air={name:'minecraft:air',states:{}},palette:Pick<Block,'name'|'states'>[]=[air],lookup=new Map([[blockKey(air),0]]),indices=new Uint16Array(4096);
  for(const b of blocks){const key=blockKey(b);let index=lookup.get(key);if(index===undefined){index=palette.length;lookup.set(key,index);palette.push(b);}const [x,y,z]=b.pos.map(n=>((n%16)+16)%16);indices[(x<<8)|(z<<4)|y]=index;}
  const bits=[1,2,3,4,5,6,8,16].find(n=>2**n>=palette.length)!,perWord=Math.floor(32/bits),words=Buffer.alloc(Math.ceil(4096/perWord)*4);
  for(let i=0;i<4096;i++){const at=Math.floor(i/perWord)*4;words.writeUInt32LE((words.readUInt32LE(at)|(indices[i]<<(i%perWord*bits)))>>>0,at);}
  return Buffer.concat([Buffer.from([9,1,sy&255,bits<<1]),words,i32(palette.length),...palette.map(p=>paletteEntry(p,version))]);
}
function varint(value:number|bigint){let n=BigInt(value);const result=[];while(n>=128n){result.push(Number(n&127n)|128);n>>=7n;}result.push(Number(n));return Buffer.from(result);}
export function crc32c(bytes:Uint8Array){let crc=0xffffffff;for(const b of bytes){crc^=b;for(let i=0;i<8;i++)crc=(crc>>>1)^((crc&1)?0x82f63b78:0);}return (crc^0xffffffff)>>>0;}
const masked=(crc:number)=>(((crc>>>15)|(crc<<17))+0xa282ead8)>>>0;
/** Mojang LevelDB accepts uncompressed WAL records, avoiding a native compression dependency. */
export function logRecords(records:Buffer[]){
  const parts:Buffer[]=[];let used=0;
  for(const record of records){let offset=0,first=true;do{
    const remaining=32768-used;if(remaining<7){parts.push(Buffer.alloc(remaining));used=0;}
    const size=Math.min(record.length-offset,32768-used-7),last=offset+size===record.length,type=first?(last?1:2):(last?4:3),data=record.subarray(offset,offset+size),header=Buffer.alloc(7);
    header.writeUInt32LE(masked(crc32c(Buffer.concat([Buffer.from([type]),data]))));header.writeUInt16LE(size,4);header[6]=type;parts.push(header,data);used=(used+7+size)%32768;offset+=size;first=false;
  }while(offset<record.length);}return Buffer.concat(parts);
}
export function leveldbFiles(entries:{key:Buffer;value:Buffer}[]):Record<string,Uint8Array>{
  const comparator=Buffer.from('leveldb.BytewiseComparator');
  const manifest=Buffer.concat([varint(1),varint(comparator.length),comparator,varint(2),varint(2),varint(3),varint(3),varint(4),varint(0)]);
  const batches:Buffer[]=[];let sequence=1n;
  for(let offset=0;offset<entries.length;offset+=256){const batch=entries.slice(offset,offset+256);batches.push(Buffer.concat([i64(sequence),u32(batch.length),...batch.map(({key,value})=>Buffer.concat([Buffer.from([1]),varint(key.length),key,varint(value.length),value]))]));sequence+=BigInt(batch.length);}
  return {'db/CURRENT':strToU8('MANIFEST-000001\n'),'db/MANIFEST-000001':logRecords([manifest]),'db/000002.log':logRecords(batches)};
}
const chunkKey=(cx:number,cz:number,type:number,sy?:number)=>Buffer.concat([i32(cx),i32(cz),Buffer.from(sy===undefined?[type]:[type,sy&255])]);
function blockEntity(b:Block){return nbtRoot({...b.nbt,x:tag('int',b.pos[0]),y:tag('int',b.pos[1]),z:tag('int',b.pos[2])});}
function entityNbt(e:Entity,uid:bigint){return nbtRoot({...e.nbt,identifier:tag('string',e.identifier),UniqueID:tag('long',uid.toString()),Pos:tag('list',e.pos.map(n=>tag('float',n))),Motion:e.nbt?.Motion||tag('list',[0,0,0].map(n=>tag('float',n))),Rotation:e.nbt?.Rotation||tag('list',[0,0].map(n=>tag('float',n))),OnGround:tag('byte',1)});}
export function exportWorld(project:Project,level:Buffer,structure:Buffer|null,includeEntities:boolean,addonFiles:Record<string,Uint8Array>={}){
  if(project.blocks.some(b=>b.pos[1]<-64||b.pos[1]>319))throw new Error('.mcworld Overworld Y must be in -64..319; use region_move to reposition the build');
  if(includeEntities&&project.entities.some(e=>e.pos[1]<-64||e.pos[1]>319))throw new Error('Entity position outside world height');
  const chunks=new Map<string,{cx:number;cz:number;blocks:Block[];entities:Entity[]}>();
  const ensure=(pos:Vec3)=>{const cx=Math.floor(pos[0]/16),cz=Math.floor(pos[2]/16),key=cx+','+cz;if(!chunks.has(key))chunks.set(key,{cx,cz,blocks:[],entities:[]});return chunks.get(key)!;};
  for(const b of project.blocks)ensure(b.pos).blocks.push(b);
  if(includeEntities)for(const e of project.entities)ensure(e.pos).entities.push(e);
  if(chunks.size>4096)throw new Error('World export supports at most 4096 occupied chunks; split the project');
  const entries:{key:Buffer;value:Buffer}[]=[];let nextId=1n;
  for(const {cx,cz,blocks,entities} of chunks.values()){
    const put=(type:number,value:Buffer,sy?:number)=>entries.push({key:chunkKey(cx,cz,type,sy),value});
    put(0x2c,Buffer.from([project.version==='1.20.12.01'?40:42]));put(0x36,i32(2));
    const heights=Buffer.alloc(512);for(let i=0;i<256;i++)heights.writeInt16LE(-64,i*2);
    const sections=new Map<number,Block[]>();
    for(const b of blocks){const sy=Math.floor(b.pos[1]/16);if(!sections.has(sy))sections.set(sy,[]);sections.get(sy)!.push(b);const x=((b.pos[0]%16)+16)%16,z=((b.pos[2]%16)+16)%16,index=(z*16+x)*2;heights.writeInt16LE(Math.max(heights.readInt16LE(index),b.pos[1]+1),index);}
    for(let sy=-4;sy<20;sy++)put(0x2f,subchunk(sections.get(sy)||[],sy,project.version),sy);
    // Disk biome palettes: bits=0, a single int32 Plains biome, no palette count.
    put(0x2b,Buffer.concat([heights,...Array.from({length:24},()=>Buffer.concat([Buffer.from([0]),i32(1)]))]));
    const tileEntities=blocks.filter(b=>b.nbt&&Object.keys(b.nbt).length);if(tileEntities.length)put(0x31,Buffer.concat(tileEntities.map(blockEntity)));
    if(entities.length){const ids:Buffer[]=[];for(const e of entities){const uid=nextId++,key=i64(uid);ids.push(key);entries.push({key:Buffer.concat([Buffer.from('actorprefix'),key]),value:entityNbt(e,uid)});}entries.push({key:Buffer.concat([Buffer.from('digp'),i32(cx),i32(cz)]),value:Buffer.concat(ids)});}
  }
  const backupNote=structure?'Includes a .mcstructure backup and complete project JSON.':'Bounds exceed 4000000 cells; dense structure backup omitted. Complete build remains in the chunk database and project JSON.';
  const readme=`DynamicX export: ${project.name}\nTarget Minecraft Bedrock: ${project.version}\nContains native LevelDB v9 subchunks, block entities and level.dat.\n${backupNote}\nThe official game was not run here; import into the target release and validate behavior.\nEntities: ${includeEntities?'included as requested; authorization must be confirmed in conversation':'excluded'}\n`;
  const files:Record<string,Uint8Array>={...addonFiles,...leveldbFiles(entries),'level.dat':level,'levelname.txt':strToU8(project.name),'dynamicx/project.json':strToU8(JSON.stringify({...project,entities:includeEntities?project.entities:[]})),'dynamicx/README.txt':strToU8(readme)};
  if(structure)files['dynamicx/structure.mcstructure']=structure;
  return {bytes:Buffer.from(zipSync(files,{level:6})),chunkCount:chunks.size,recordCount:entries.length,notes:['Written in Bedrock format; validate in the target Minecraft version.','Secondary fluid layers are unsupported; the project uses a single-layer block model.',backupNote]};
}
