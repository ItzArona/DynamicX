import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import type { Block, Preview, Vec3 } from './types';
import { blockKey } from './types';
import type { ViewportHandle } from './Viewport';

interface Props { preview: Preview | null; layer: number | null; selected: Block | null; selectionBox?:{from:Vec3;to:Vec3}; onSelect: (block: Block) => void; onStats: (stats: {visible:number;missing:string[];loading:boolean})=>void }
type Point=[number,number];
type Face='up'|'down'|'north'|'south'|'east'|'west';
interface Polygon {block:Block;points:Point[];texture:CanvasImageSource;textureSize:number;shade:number;depth:number}
interface State {scale:number;pan:Point;view:number;center:[number,number,number];polygons:Polygon[];width:number;height:number;draw:()=>void;fit:()=>void}
const rotate=(x:number,z:number,view:number):Point=>view===1?[-z,x]:view===2?[-x,-z]:view===3?[z,-x]:[x,z];
function orientationFace(face:Face,block:Block):Face {
  const s=block.states;
  if(s.pillar_axis==='x'){if(face==='east'||face==='west')return 'up';if(face==='up')return 'east';}
  if(s.pillar_axis==='z'){if(face==='north'||face==='south')return 'up';if(face==='up')return 'north';}
  if(face==='up'||face==='down')return face;
  const order:Face[]=['north','east','south','west'];
  const cardinal=s['minecraft:cardinal_direction'];
  const turns=typeof cardinal==='string'?({north:0,east:1,south:2,west:3} as Record<string,number>)[cardinal]||0:({2:0,5:1,3:2,4:3} as Record<number,number>)[Number(s.facing_direction)]||0;
  return order[(order.indexOf(face)-turns+4)%4];
}
function hitPoint(point:Point,polygon:Point[]) {let inside=false;for(let i=0,j=polygon.length-1;i<polygon.length;j=i++){const a=polygon[i],b=polygon[j];if(((a[1]>point[1])!==(b[1]>point[1]))&&(point[0]<(b[0]-a[0])*(point[1]-a[1])/(b[1]-a[1])+a[0]))inside=!inside;}return inside;}

export const IsometricPreview=forwardRef<ViewportHandle,Props>(function IsometricPreview({preview,layer,selected,selectionBox,onSelect,onStats},ref){
  const canvasRef=useRef<HTMLCanvasElement>(null),containerRef=useRef<HTMLDivElement>(null),state=useRef<State|null>(null),projectId=useRef('');
  const callbacks=useRef({onSelect,onStats});callbacks.current={onSelect,onStats};const selection=useRef(selected);selection.current=selected;const region=useRef(selectionBox);region.current=selectionBox;
  const [view,setView]=useState(0),[topView,setTopView]=useState(false),[limit,setLimit]=useState(false);
  useImperativeHandle(ref,()=>({fit:()=>state.current?.fit(),view:mode=>{if(mode==='perspective'){setTopView(false);}else if(mode==='front'){setTopView(false);setView(0);}else if(mode==='top'){setTopView(true);}}}),[]);
  useEffect(()=>{
    const canvas=canvasRef.current,container=containerRef.current;if(!canvas||!container)return;const ctx=canvas.getContext('2d');if(!ctx)return;
    const s:State={scale:16,pan:[0,0],view:0,center:[0,0,0],polygons:[],width:1,height:1,draw:()=>{},fit:()=>{}};state.current=s;
    const project=(p:Point):Point=>[p[0]*s.scale+s.width/2+s.pan[0],p[1]*s.scale+s.height/2+s.pan[1]];
    s.draw=()=>{
      const dpr=Math.min(window.devicePixelRatio,2);ctx.setTransform(dpr,0,0,dpr,0,0);ctx.fillStyle='#dbe6ec';ctx.fillRect(0,0,s.width,s.height);ctx.imageSmoothingEnabled=false;
      for(const p of s.polygons){const points=p.points.map(project);const xs=points.map(v=>v[0]),ys=points.map(v=>v[1]);if(Math.max(...xs)<0||Math.min(...xs)>s.width||Math.max(...ys)<0||Math.min(...ys)>s.height)continue;
        const [a,b,,d]=points;ctx.save();ctx.beginPath();ctx.moveTo(...a);for(const point of points.slice(1))ctx.lineTo(...point);ctx.closePath();ctx.clip();
        const textureSize=p.textureSize;ctx.transform((b[0]-a[0])/textureSize,(b[1]-a[1])/textureSize,(d[0]-a[0])/textureSize,(d[1]-a[1])/textureSize,a[0],a[1]);ctx.drawImage(p.texture,0,0,textureSize,textureSize,0,0,textureSize,textureSize);if(p.shade){ctx.fillStyle=`rgba(25,41,58,${p.shade})`;ctx.fillRect(0,0,textureSize,textureSize);}ctx.restore();
        if(selection.current?.pos.join(',')===p.block.pos.join(',')||(region.current&&p.block.pos.every((v,i)=>v>=Math.min(region.current!.from[i],region.current!.to[i])&&v<=Math.max(region.current!.from[i],region.current!.to[i])))){ctx.strokeStyle='#286ed0';ctx.lineWidth=2;ctx.beginPath();ctx.moveTo(...points[0]);for(const point of points.slice(1))ctx.lineTo(...point);ctx.closePath();ctx.stroke();}
      }
    };
    s.fit=()=>{if(!s.polygons.length){s.scale=16;s.pan=[0,0];s.draw();return;}let minX=Infinity,maxX=-Infinity,minY=Infinity,maxY=-Infinity;for(const p of s.polygons)for(const [x,y]of p.points){minX=Math.min(minX,x);maxX=Math.max(maxX,x);minY=Math.min(minY,y);maxY=Math.max(maxY,y);}s.scale=Math.min((s.width*.84)/Math.max(1,maxX-minX),(s.height*.79)/Math.max(1,maxY-minY));s.scale=Math.max(.1,Math.min(50,s.scale));s.pan=[-(minX+maxX)*s.scale/2,-(minY+maxY)*s.scale/2+5];s.draw();};
    const resize=()=>{s.width=Math.max(1,container.clientWidth);s.height=Math.max(1,container.clientHeight);const dpr=Math.min(window.devicePixelRatio,2);canvas.width=Math.round(s.width*dpr);canvas.height=Math.round(s.height*dpr);s.draw();};const observer=new ResizeObserver(resize);observer.observe(container);resize();
    let pointer:Point|null=null,last:Point=[0,0];const down=(event:PointerEvent)=>{pointer=[event.clientX,event.clientY];last=pointer;canvas.setPointerCapture(event.pointerId);};const move=(event:PointerEvent)=>{if(!pointer)return;const delta:Point=[event.clientX-last[0],event.clientY-last[1]];s.pan=[s.pan[0]+delta[0],s.pan[1]+delta[1]];last=[event.clientX,event.clientY];s.draw();};const up=(event:PointerEvent)=>{if(pointer&&Math.hypot(event.clientX-pointer[0],event.clientY-pointer[1])<5){const rect=canvas.getBoundingClientRect();const point:Point=[(event.clientX-rect.left-s.width/2-s.pan[0])/s.scale,(event.clientY-rect.top-s.height/2-s.pan[1])/s.scale];for(let i=s.polygons.length-1;i>=0;i--){if(hitPoint(point,s.polygons[i].points)){callbacks.current.onSelect(s.polygons[i].block);break;}}}pointer=null;};const wheel=(event:WheelEvent)=>{event.preventDefault();const old=s.scale;const rect=canvas.getBoundingClientRect();const x=event.clientX-rect.left-s.width/2,y=event.clientY-rect.top-s.height/2;s.scale=Math.max(.08,Math.min(90,s.scale*Math.exp(-event.deltaY*.0015)));s.pan=[x-(x-s.pan[0])*s.scale/old,y-(y-s.pan[1])*s.scale/old];s.draw();};const context=(event:Event)=>event.preventDefault();
    canvas.addEventListener('pointerdown',down);canvas.addEventListener('pointermove',move);canvas.addEventListener('pointerup',up);canvas.addEventListener('pointercancel',()=>{pointer=null;});canvas.addEventListener('wheel',wheel,{passive:false});canvas.addEventListener('contextmenu',context);
    return()=>{state.current=null;observer.disconnect();canvas.removeEventListener('pointerdown',down);canvas.removeEventListener('pointermove',move);canvas.removeEventListener('pointerup',up);canvas.removeEventListener('wheel',wheel);canvas.removeEventListener('contextmenu',context);};
  },[]);
  useEffect(()=>{
    const s=state.current;if(!s)return;let cancelled=false;s.polygons=[];s.draw();if(!preview){callbacks.current.onStats({visible:0,missing:[],loading:false});return;}
    callbacks.current.onStats({visible:0,missing:preview.missing,loading:true});const missing=new Set(preview.missing),images=new Map<string,HTMLImageElement>(),urls=new Set<string>();
    for(const definition of Object.values(preview.definitions))if(!definition.warning)for(const url of Object.values(definition.faces))if(url)urls.add(url);
    const loaded=Promise.allSettled([...urls].map(url=>new Promise<void>((resolve,reject)=>{const image=new Image();image.onload=()=>{images.set(url,image);resolve();};image.onerror=()=>reject(new Error(url));image.src=url;})));
    void loaded.then(()=>{
      if(cancelled)return;const visible=preview.project.blocks.filter(b=>(layer===null||b.pos[1]<=layer)&&!b.name.endsWith(':air'));const occupied=new Map(visible.map(b=>[b.pos.join(','),b]));const polygons:Polygon[]=[];const tinted=new Map<string,HTMLCanvasElement>();let count=0,capped=false;
      let minX=Infinity,maxX=-Infinity,minY=Infinity,maxY=-Infinity,minZ=Infinity,maxZ=-Infinity;for(const b of visible){minX=Math.min(minX,b.pos[0]);maxX=Math.max(maxX,b.pos[0]);minY=Math.min(minY,b.pos[1]);maxY=Math.max(maxY,b.pos[1]);minZ=Math.min(minZ,b.pos[2]);maxZ=Math.max(maxZ,b.pos[2]);}const center:[number,number,number]=visible.length?[(minX+maxX)/2,(minY+maxY)/2,(minZ+maxZ)/2]:[0,0,0];s.center=center;s.view=view;
      const iso=(x:number,y:number,z:number):Point=>{const [rx,rz]=rotate(x-center[0],z-center[2],view);return topView?[rx,rz]:[rx-rz,(rx+rz)*.5-(y-center[1])];};
      const neighborsByView=[['east','south'],['south','west'],['west','north'],['north','east']] as Face[][];
      const faces:Face[]=topView?['up']:['up',...neighborsByView[view]];
      const offset:Record<Face,[number,number,number]>={up:[0,1,0],down:[0,-1,0],east:[1,0,0],west:[-1,0,0],south:[0,0,1],north:[0,0,-1]};
      const opaque=(block:Block|undefined)=>{if(!block)return false;const definition=preview.definitions[blockKey(block)];return definition&&!definition.warning&&!definition.transparent&&(!definition.geometry||definition.geometry==='cube');};
      for(const block of visible){const definition=preview.definitions[blockKey(block)];if(!definition||definition.warning||Object.keys(definition.faces).length!==6){missing.add(block.name);continue;}const [x,y,z]=block.pos;const upper=block.states.top_slot_bit===true||block.states.top_slot_bit===1||block.states['minecraft:vertical_half']==='top';let bottom=y,top=y+1;if(definition.geometry==='slab'){bottom=upper?y+.5:y;top=upper?y+1:y+.5;}if(definition.geometry==='wire')top=y+.025;
        if(!Object.values(definition.faces).every(url=>!!url&&images.has(url))){missing.add(block.name);continue;}let added=false;for(const face of faces){const neighbor=offset[face];if(opaque(block)&&opaque(occupied.get([x+neighbor[0],y+neighbor[1],z+neighbor[2]].join(','))))continue;const url=definition.faces[definition.facesResolved?face:orientationFace(face,block)];const image=url?images.get(url):undefined;if(!image){missing.add(block.name);continue;}
          const officialTint=(['minecraft:grass','minecraft:grass_block'].includes(block.name)&&face!=='up')?undefined:definition.faceTints?.[definition.facesResolved?face:orientationFace(face,block)];let source:CanvasImageSource=image;const textureSize=Math.min(image.naturalWidth,image.naturalHeight);if(officialTint){const tintKey=url+'|'+officialTint;let bitmap=tinted.get(tintKey);if(!bitmap){bitmap=document.createElement('canvas');bitmap.width=textureSize;bitmap.height=textureSize;const context=bitmap.getContext('2d');if(context){context.drawImage(image,0,0,textureSize,textureSize,0,0,textureSize,textureSize);context.globalCompositeOperation='multiply';context.fillStyle=officialTint;context.fillRect(0,0,textureSize,textureSize);context.globalCompositeOperation='destination-in';context.drawImage(image,0,0,textureSize,textureSize,0,0,textureSize,textureSize);}tinted.set(tintKey,bitmap);}source=bitmap;}let corners:[number,number,number][];
          if(face==='up')corners=[[x,top,z],[x+1,top,z],[x+1,top,z+1],[x,top,z+1]];
          else if(face==='south')corners=[[x,top,z+1],[x+1,top,z+1],[x+1,bottom,z+1],[x,bottom,z+1]];
          else if(face==='north')corners=[[x+1,top,z],[x,top,z],[x,bottom,z],[x+1,bottom,z]];
          else if(face==='east')corners=[[x+1,top,z+1],[x+1,top,z],[x+1,bottom,z],[x+1,bottom,z+1]];
          else corners=[[x,top,z],[x,top,z+1],[x,bottom,z+1],[x,bottom,z]];
          const [rx,rz]=rotate(x-center[0],z-center[2],view);polygons.push({block,points:corners.map(c=>iso(...c)),texture:source,textureSize,shade:face==='up'?0:face===faces[1]?.09:.2,depth:topView?y:rx+rz+(y-center[1])*.002+(face==='up'?.001:0)});added=true;
        }if(added)count++;if(count>=40000){capped=true;break;}
      }
      polygons.sort((a,b)=>a.depth-b.depth);s.polygons=polygons;setLimit(capped);if(projectId.current!==preview.project.id||s.scale===16){projectId.current=preview.project.id;s.fit();}else s.draw();callbacks.current.onStats({visible:count,missing:[...missing],loading:false});
    });return()=>{cancelled=true;};
  },[preview,layer,view,topView]);
  useEffect(()=>state.current?.draw(),[selected,selectionBox]);
  return <div ref={containerRef} className="isometric-view"><canvas ref={canvasRef} aria-label="官方材质等角预览；拖动平移，滚轮缩放，点击方块检查" tabIndex={0}/>{preview?.project.blocks.length?<div className="fallback-caption"><span>{topView?'俯视':'等角'}预览 · 此浏览器未提供 WebGL · 动画及实体预览不可用</span><button onClick={()=>setView(v=>(v+1)%4)}>旋转 90°</button></div>:null}{limit&&<p className="fallback-limit">等角预览显示前 40,000 个表面方块。请使用剖层查看其余部分。</p>}{preview?.project.blocks.length?<p className="fallback-help">拖动平移，滚轮缩放。部分非立方体形状简化显示，导出保留完整状态。</p>:null}</div>;
});
