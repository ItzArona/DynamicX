import type { Block, Entity, TextureAnimation, Vec3 } from './types';

export function spriteFrame(animation: TextureAnimation, width: number, height: number, seconds: number) {
  const fw=animation.width ?? (animation.height ? width : Math.min(width,height)),fh=animation.height ?? fw;
  if(!fw||!fh||width%fw||height%fh)return null;
  const columns=width/fw,rows=height/fh,count=columns*rows;
  if(count>4096)return null;
  const frames=animation.frames || Array.from({length:count},(_,index)=>({index,time:animation.ticksPerFrame}));
  if(!frames.length||frames.some(f=>f.index>=count))return null;
  const duration=frames.reduce((n,f)=>n+f.time,0);let tick=((Math.floor(seconds*20)%duration)+duration)%duration,frame=frames[0].index;
  for(const f of frames){frame=f.index;if(tick<f.time)break;tick-=f.time;}
  return {x:(frame%columns)/columns,y:1-(Math.floor(frame/columns)+1)/rows,width:1/columns,height:1/rows,index:frame};
}

const shapeNames=['north_south','east_west','ascending_east','ascending_west','ascending_north','ascending_south','south_east','south_west','north_west','north_east'];
export const railShape=(block:Block)=>String(block.states.shape??shapeNames[Number(block.states.rail_direction??0)]??'unsupported');
const endpoints:Record<string,[Vec3,Vec3]>={
  north_south:[[.5,.1,0],[.5,.1,1]],east_west:[[0,.1,.5],[1,.1,.5]],
  ascending_east:[[0,.1,.5],[1,1.1,.5]],ascending_west:[[0,1.1,.5],[1,.1,.5]],
  ascending_north:[[.5,1.1,0],[.5,.1,1]],ascending_south:[[.5,.1,0],[.5,1.1,1]],
  south_east:[[.5,.1,1],[1,.1,.5]],south_west:[[.5,.1,1],[0,.1,.5]],north_west:[[.5,.1,0],[0,.1,.5]],north_east:[[.5,.1,0],[1,.1,.5]]
};
const distance=(a:Vec3,b:Vec3)=>Math.hypot(...a.map((n,i)=>n-b[i]));
export interface RailSegment {a:Vec3;b:Vec3;key:string}
export function railNetwork(blocks:Block[]) {
  const rails=new Map<string,RailSegment>();
  for(const b of blocks){if(!/^minecraft:(?:(?:powered|golden|detector|activator)_)?rail$/.test(b.name))continue;const e=endpoints[railShape(b)];if(e)rails.set(b.pos.join(','),{key:b.pos.join(','),a:e[0].map((n,i)=>n+b.pos[i]) as Vec3,b:e[1].map((n,i)=>n+b.pos[i]) as Vec3});}
  const byEnd=new Map<string,RailSegment[]>();
  const key=(pos:Vec3)=>pos.map(n=>Math.round(n*100)).join(',');
  for(const rail of rails.values())for(const p of [rail.a,rail.b]){const k=key(p),list=byEnd.get(k)||[];list.push(rail);byEnd.set(k,list);}
  return {rails,byEnd,key};
}
export function minecartPath(entity:Entity,network:ReturnType<typeof railNetwork>):Vec3[] {
  const [x,y,z]=entity.pos.map(Math.floor);let first:RailSegment|undefined;
  for(const dy of [0,-1,1]){first=network.rails.get([x,y+dy,z].join(','));if(first)break;}
  if(!first)return [entity.pos];
  const visited=new Set<string>(),points:Vec3[]=[];let rail=first,entry=rail.a;
  for(let i=0;i<4096;i++){
    visited.add(rail.key);const exit=distance(entry,rail.a)<.001?rail.b:rail.a;
    if(!points.length)points.push(entry);points.push(exit);
    const candidates=(network.byEnd.get(network.key(exit))||[]).filter(r=>r!==rail);
    // Ambiguous junctions stop instead of inventing routing or redstone behavior.
    if(candidates.length!==1)break;
    const next=candidates[0];if(visited.has(next.key))break;
    rail=next;entry=distance(exit,rail.a)<.001?rail.a:rail.b;
  }
  return points;
}
export function pathSample(points:Vec3[],seconds:number,speed=2) {
  if(points.length<2)return {pos:points[0]||[0,0,0] as Vec3,yaw:0};
  const lengths=points.slice(1).map((p,i)=>distance(points[i],p)),total=lengths.reduce((a,b)=>a+b,0);
  if(!total)return {pos:points[0],yaw:0};
  let progress=(seconds*speed)%(2*total),reverse=progress>total;if(reverse)progress=2*total-progress;
  for(let i=0;i<lengths.length;i++){
    if(progress<=lengths[i]||i===lengths.length-1){const a=points[i],b=points[i+1],t=lengths[i]?progress/lengths[i]:0;return {pos:a.map((n,j)=>n+(b[j]-n)*t) as Vec3,yaw:Math.atan2(b[0]-a[0],b[2]-a[2])+(reverse?Math.PI:0)};}progress-=lengths[i];
  }
  return {pos:points[0],yaw:0};
}
export function entityMotion(entity:Entity):Vec3 {
  const tag=entity.nbt?.Motion||entity.nbt?.motion,values=tag?.value;
  if(!Array.isArray(values)||values.length!==3)return [0,0,0];
  const v=values.map(n=>Number(typeof n==='object'?n?.value:n));
  return v.every(n=>Number.isFinite(n)&&Math.abs(n)<=10)?v as Vec3:[0,0,0];
}
