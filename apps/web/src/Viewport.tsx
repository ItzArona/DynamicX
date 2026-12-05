import { spriteFrame, railNetwork, minecartPath, pathSample, entityMotion, railShape } from './animation';
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { IsometricPreview } from './IsometricPreview';
import { useReducedMotion } from './components/motion';
import type { Block, BlockDefinition, Preview, Vec3, TextureAnimation, LogicRun } from './types';
import { blockKey } from './types';

export interface ViewportHandle { fit: () => void; view: (mode: 'perspective' | 'top' | 'front') => void }
interface Props { playing?:boolean; logicRun?:LogicRun|null; preview: Preview | null; layer: number | null; selected: Block | null; selectionBox?: {from:Vec3;to:Vec3}; onSelect: (block: Block) => void; onStats: (stats: {visible: number; missing: string[]; loading: boolean}) => void }
interface Runtime { animate?:(time:number)=>void; animationTime:number; renderer: THREE.WebGLRenderer; scene: THREE.Scene; camera: THREE.PerspectiveCamera; controls: OrbitControls; world: THREE.Group; selection: THREE.LineSegments; grid: THREE.GridHelper; render: () => void; fit: () => void; bounds: THREE.Box3; disposeWorld: () => void }
const faceOrder = ['east','west','up','down','south','north'] as const;
const neighbors = [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]];
function parts(def: BlockDefinition, block: Block): THREE.BoxGeometry[] {
  const geometry = (x:number,y:number,z:number,px=0,py=0,pz=0) => new THREE.BoxGeometry(x,y,z).translate(px,py,pz);
  const upper = block.states.top_slot_bit === true || block.states.top_slot_bit === 1 || block.states['minecraft:vertical_half'] === 'top' || block.states.upside_down_bit === true || block.states.upside_down_bit === 1;
  if(def.geometry==='slab')return [geometry(1,.5,1,0,upper?.25:-.25)];
  if(def.geometry==='stairs')return [geometry(1,.5,1,0,upper?.25:-.25),geometry(1,.5,.5,0,upper?-.25:.25,.25)];
  if(def.geometry==='sign')return [geometry(.9,.5,.12,0,.18),geometry(.12,.5,.12,0,-.25)];
  if(def.geometry==='torch')return [geometry(.16,.65,.16,0,-.175)];
  if(def.geometry==='rail')return [geometry(1,.035,1,0,-.48)];
  if(def.geometry==='wire')return [geometry(1,.025,1,0,-.485)];
  return [geometry(1,1,1)];
}
function rotation(block: Block, definition: BlockDefinition): THREE.Euler {
  if(definition.facesResolved)return new THREE.Euler();
  const s = block.states;
  if(definition.geometry==='rail'){const shape=railShape(block),turn=({east_west:1,ascending_east:1,ascending_west:1,south_east:0,south_west:1,north_west:2,north_east:3} as Record<string,number>)[shape]||0;return new THREE.Euler(0,turn*Math.PI/2,0);}
  if(s.pillar_axis==='x')return new THREE.Euler(0,0,-Math.PI/2);
  if(s.pillar_axis==='z')return new THREE.Euler(Math.PI/2,0,0);
  if(definition.geometry==='stairs') {const d=Number(s.weirdo_direction ?? 0);return new THREE.Euler(0,[Math.PI/2,-Math.PI/2,0,Math.PI][d] ?? 0,0);}
  const facing = s['minecraft:cardinal_direction'];
  if(typeof facing==='string')return new THREE.Euler(0,({north:0,south:Math.PI,east:-Math.PI/2,west:Math.PI/2} as Record<string,number>)[facing]||0,0);
  if(s.ground_sign_direction!==undefined)return new THREE.Euler(0,-Number(s.ground_sign_direction)*Math.PI/8,0);
  if(s.facing_direction!==undefined) {const n=Number(s.facing_direction);if(n===0)return new THREE.Euler(-Math.PI/2,0,0);if(n===1)return new THREE.Euler(Math.PI/2,0,0);return new THREE.Euler(0,({2:0,3:Math.PI,4:Math.PI/2,5:-Math.PI/2} as Record<number,number>)[n] || 0,0);}
  return new THREE.Euler();
}

export const Viewport = forwardRef<ViewportHandle, Props>(function Viewport({preview, playing=false, logicRun, layer, selected, selectionBox, onSelect, onStats}, ref) {
  const host = useRef<HTMLDivElement>(null), runtime = useRef<Runtime | null>(null), previousProject = useRef<string | null>(null), previousEmpty = useRef(true);
  const callbacks = useRef({onSelect,onStats});callbacks.current={onSelect,onStats};
  const [error,setError]=useState('');
  const playback=useRef({playing,logicRun});playback.current={playing,logicRun};
  const reducedMotion=useReducedMotion();
  const fallback=useRef<ViewportHandle>(null);
  useImperativeHandle(ref,()=>({fit:()=>{if(runtime.current)runtime.current.fit();else fallback.current?.fit();},view:(mode)=>{const r=runtime.current;if(!r){fallback.current?.view(mode);return;}const center=r.bounds.isEmpty()?new THREE.Vector3():r.bounds.getCenter(new THREE.Vector3());const distance=Math.max(15,r.bounds.getSize(new THREE.Vector3()).length());const delta=mode==='top'?new THREE.Vector3(0,distance,.001):mode==='front'?new THREE.Vector3(0,distance*.12,distance):new THREE.Vector3(distance*.65,distance*.5,distance*.7);r.camera.position.copy(center).add(delta);r.controls.target.copy(center);r.controls.update();r.render();}}),[]);
  useEffect(()=>{
    const container=host.current;if(!container)return;
    let renderer: THREE.WebGLRenderer;
    try{renderer=new THREE.WebGLRenderer({antialias:true,alpha:false,powerPreference:'high-performance'});}catch{setError('浏览器无法创建 WebGL 画布。请使用启用硬件加速的浏览器打开工作台；编辑与导出仍可使用。');return;}
    renderer.setPixelRatio(Math.min(window.devicePixelRatio,2));renderer.outputColorSpace=THREE.SRGBColorSpace;renderer.setClearColor('#dbe6ec');container.appendChild(renderer.domElement);
    renderer.domElement.tabIndex=0;renderer.domElement.setAttribute('aria-label','建筑三维预览。拖动旋转，滚轮缩放，右键拖动平移，点击方块检查。');
    const scene=new THREE.Scene();const camera=new THREE.PerspectiveCamera(42,1,.1,100000);camera.position.set(30,26,36);
    const controls=new OrbitControls(camera,renderer.domElement);controls.enableDamping=!window.matchMedia('(prefers-reduced-motion: reduce)').matches;controls.dampingFactor=.1;controls.maxPolarAngle=Math.PI*.97;controls.minDistance=.5;controls.target.set(0,3,0);
    scene.add(new THREE.HemisphereLight('#ffffff','#7890a2',2.3));const light=new THREE.DirectionalLight('#fff7e9',2.4);light.position.set(-35,60,30);scene.add(light);
    const grid=new THREE.GridHelper(80,80,'#879eac','#bbcbd4');grid.position.y=-.52;grid.visible=false;scene.add(grid);
    const world=new THREE.Group();scene.add(world);const selection=new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(1.025,1.025,1.025)),new THREE.LineBasicMaterial({color:'#174bba',depthTest:false}));selection.renderOrder=10;selection.visible=false;scene.add(selection);
    let needsRender=true,frame=0;const render=()=>{needsRender=true;};
    const r:Runtime={animationTime:0,renderer,scene,camera,controls,world,selection,grid,bounds:new THREE.Box3(),render,disposeWorld:()=>{
      r.animate=undefined;r.animationTime=0;
      const materials=new Set<THREE.Material>(),textures=new Set<THREE.Texture>();
      world.traverse(obj=>{if(obj instanceof THREE.Mesh){obj.geometry.dispose();for(const m of Array.isArray(obj.material)?obj.material:[obj.material]){materials.add(m);const map=(m as THREE.MeshLambertMaterial).map;if(map)textures.add(map);}}});materials.forEach(m=>m.dispose());textures.forEach(t=>t.dispose());world.clear();
    },fit:()=>{if(r.bounds.isEmpty()){controls.target.set(0,3,0);camera.position.set(30,26,36);}else{const size=r.bounds.getSize(new THREE.Vector3()),center=r.bounds.getCenter(new THREE.Vector3());const diameter=Math.max(size.x,size.y,size.z,5);const distance=diameter/(2*Math.tan(camera.fov*Math.PI/360))/Math.min(camera.aspect,1);controls.target.copy(center);camera.position.copy(center).add(new THREE.Vector3(.75,.58,.85).normalize().multiplyScalar(distance*1.45));camera.far=Math.max(10000,distance*20);camera.updateProjectionMatrix();}controls.update();render();}};
    runtime.current=r;
    const resize=()=>{const w=Math.max(1,container.clientWidth),h=Math.max(1,container.clientHeight);renderer.setSize(w,h,false);camera.aspect=w/h;camera.updateProjectionMatrix();render();};const observer=new ResizeObserver(resize);observer.observe(container);resize();
    let last=performance.now();const loop=()=>{frame=requestAnimationFrame(loop);const now=performance.now(),dt=Math.min(.1,(now-last)/1000);last=now;if(!document.hidden&&playback.current.playing&&r.animate){r.animationTime+=dt;r.animate(r.animationTime);needsRender=true;}if(controls.update())needsRender=true;if(needsRender){renderer.render(scene,camera);needsRender=false;}};loop();controls.addEventListener('change',render);
    let pointer=[0,0];const down=(event:PointerEvent)=>{pointer=[event.clientX,event.clientY];};const up=(event:PointerEvent)=>{if(event.button!==0||Math.hypot(event.clientX-pointer[0],event.clientY-pointer[1])>5)return;const rect=renderer.domElement.getBoundingClientRect();const ray=new THREE.Raycaster();ray.setFromCamera(new THREE.Vector2((event.clientX-rect.left)/rect.width*2-1,-(event.clientY-rect.top)/rect.height*2+1),camera);const hit=ray.intersectObjects(world.children,false)[0];if(hit?.instanceId!==undefined){const block=(hit.object.userData.blocks as Block[])[hit.instanceId];if(block)callbacks.current.onSelect(block);}};
    const context=(event:Event)=>event.preventDefault();renderer.domElement.addEventListener('pointerdown',down);renderer.domElement.addEventListener('pointerup',up);renderer.domElement.addEventListener('contextmenu',context);
    const lost=(event:Event)=>{event.preventDefault();setError('WebGL 上下文已丢失，请刷新页面以重新加载预览。');};renderer.domElement.addEventListener('webglcontextlost',lost);
    return()=>{runtime.current=null;cancelAnimationFrame(frame);observer.disconnect();controls.dispose();r.disposeWorld();grid.geometry.dispose();(grid.material as THREE.Material).dispose();selection.geometry.dispose();(selection.material as THREE.Material).dispose();renderer.dispose();container.replaceChildren();};
  },[]);
  useEffect(()=>{if(runtime.current)runtime.current.controls.enableDamping=!reducedMotion;},[reducedMotion]);
  useEffect(()=>{
    const r=runtime.current;if(!r)return;let cancelled=false;r.disposeWorld();r.bounds.makeEmpty();
    const missing=new Set(preview?.missing||[]);const textureCache=new Map<string,Promise<THREE.Texture>>(),loadedTextures=new Set<THREE.Texture>();
    const loader=new THREE.TextureLoader();const animated:{texture:THREE.Texture;metadata:TextureAnimation}[]=[];
    const texture=(url:string,metadata?:TextureAnimation)=>{const key=url+JSON.stringify(metadata);let promise=textureCache.get(key);if(!promise){promise=loader.loadAsync(url).then(t=>{t.magFilter=THREE.NearestFilter;t.minFilter=THREE.NearestFilter;t.generateMipmaps=false;t.colorSpace=THREE.SRGBColorSpace;const img=t.image as HTMLImageElement;if(metadata){const frame=spriteFrame(metadata,img.width,img.height,0);if(frame){t.repeat.set(frame.width,frame.height);t.offset.set(frame.x,frame.y);animated.push({texture:t,metadata});}}else if(img.height>img.width&&img.height%img.width===0){t.repeat.y=img.width/img.height;t.offset.y=1-t.repeat.y;}loadedTextures.add(t);return t;});textureCache.set(key,promise);}return promise;};
    if(!preview){previousEmpty.current=true;r.render();callbacks.current.onStats({visible:0,missing:[],loading:false});return;}
    callbacks.current.onStats({visible:0,missing:[...missing],loading:true});
    const visible=preview.project.blocks.filter(b=>(layer===null||b.pos[1]<=layer)&&!b.name.endsWith(':air'));
    const occupied=new Map(visible.map(b=>[b.pos.join(','),b]));const groups=new Map<string,Block[]>();
    const opaque=(b:Block|undefined)=>{if(!b)return false;const def=preview.definitions[blockKey(b)];return !!def&&!def.warning&&!def.transparent&&(!def.geometry||def.geometry==='cube');};
    for(const b of visible){const key=blockKey(b),def=preview.definitions[key];if(!def||def.warning||faceOrder.some(f=>!def.faces[f])){missing.add(b.name);continue;}if(opaque(b)&&neighbors.every(n=>opaque(occupied.get(b.pos.map((c,i)=>c+n[i]).join(',')))))continue;const list=groups.get(key)||[];list.push(b);groups.set(key,list);}
    let rendered=0;
    void (async()=>{
      for(const [key,blocks]of groups){if(cancelled)break;const definition=preview.definitions[key];let maps:THREE.Texture[];try{maps=await Promise.all(faceOrder.map(f=>texture(definition.faces[f]!,definition.animations?.[f])));}catch{missing.add(blocks[0].name);continue;}if(cancelled)break;
        const materials=maps.map((map,i)=>new THREE.MeshLambertMaterial({map,transparent:definition.transparent,opacity:1,alphaTest:.15,side:THREE.FrontSide,color:(['minecraft:grass','minecraft:grass_block'].includes(blocks[0].name)&&faceOrder[i]!=='up')?'#ffffff':definition.faceTints?.[faceOrder[i]]||'#ffffff'}));
        const transform=new THREE.Object3D(),geometries=parts(definition,blocks[0]);
        for(const geometry of geometries){const mesh=new THREE.InstancedMesh(geometry,materials,blocks.length);mesh.userData.blocks=blocks;
          for(let i=0;i<blocks.length;i++){const b=blocks[i];transform.position.set(b.pos[0]+.5,b.pos[1]+.5,b.pos[2]+.5);transform.rotation.copy(rotation(b,definition));transform.updateMatrix();mesh.setMatrixAt(i,transform.matrix);r.bounds.expandByPoint(new THREE.Vector3(...b.pos));r.bounds.expandByPoint(new THREE.Vector3(b.pos[0]+1,b.pos[1]+1,b.pos[2]+1));}
          mesh.instanceMatrix.needsUpdate=true;mesh.computeBoundingSphere();r.world.add(mesh);r.render();
        }rendered+=blocks.length;
      }
      if(cancelled){loadedTextures.forEach(t=>t.dispose());return;}
      const entities=new THREE.Group();r.world.add(entities);
      const network=railNetwork(preview.project.blocks),moving:{mesh:THREE.Object3D;path:Vec3[];origin:Vec3;motion:Vec3;cart:boolean}[]=[];
      for(const entity of preview.project.entities.slice(0,2000)){
        if(layer!==null&&entity.pos[1]>layer)continue;
        const cart=/^minecraft:(?:(?:chest|furnace|hopper|tnt|command_block|spawner)_)?minecart$/.test(entity.identifier);
        const mesh=cart?new THREE.Group():new THREE.Mesh(new THREE.OctahedronGeometry(.24),new THREE.MeshBasicMaterial({color:'#b78a4f',wireframe:true}));
        if(cart){const material=new THREE.MeshLambertMaterial({color:'#77838d'});for(const [x,y,z,px,py,pz] of [[.98,.15,.98,0,.1,0],[.12,.5,.98,-.43,.35,0],[.12,.5,.98,.43,.35,0],[.75,.5,.12,0,.35,-.43],[.75,.5,.12,0,.35,.43]]){const part=new THREE.Mesh(new THREE.BoxGeometry(x,y,z),material);part.position.set(px,py,pz);mesh.add(part);}}
        const path=cart?minecartPath(entity,network):[entity.pos];mesh.position.set(...path[0]);entities.add(mesh);r.bounds.expandByPoint(new THREE.Vector3(...entity.pos));moving.push({mesh,path,origin:entity.pos,motion:entityMotion(entity),cart});
      }
      let activeRun:LogicRun|null|undefined,traceIndex=0,lastTick=-1;const indicators=new Map<string,THREE.Mesh>();
      const updateLogic=(time:number)=>{
        const run=playback.current.logicRun;
        if(activeRun!==run){for(const mesh of indicators.values()){entities.remove(mesh);mesh.geometry.dispose();(mesh.material as THREE.Material).dispose();}indicators.clear();activeRun=run;traceIndex=0;lastTick=-1;}
        if(!run)return;
        const tick=Math.floor(time*20)%run.ticks;
        if(tick<lastTick){traceIndex=0;for(const mesh of indicators.values())mesh.visible=false;}lastTick=tick;
        while(traceIndex<run.trace.length&&run.trace[traceIndex].tick<=tick){const event=run.trace[traceIndex++];if(event.power===undefined||layer!==null&&event.pos[1]>layer)continue;const key=event.pos.join(',');let mesh=indicators.get(key);if(!mesh&&indicators.size<2048){mesh=new THREE.Mesh(new THREE.BoxGeometry(1.02,1.02,1.02),new THREE.MeshBasicMaterial({color:'#ffb22e',transparent:true,opacity:.3,depthWrite:false}));mesh.position.set(event.pos[0]+.5,event.pos[1]+.5,event.pos[2]+.5);indicators.set(key,mesh);entities.add(mesh);}if(mesh)mesh.visible=event.power>0;}
      };
      r.animate=(time)=>{
        for(const {texture,metadata} of animated){const img=texture.image as HTMLImageElement,frame=spriteFrame(metadata,img.width,img.height,time);if(frame)texture.offset.set(frame.x,frame.y);}
        for(const item of moving){if(item.cart){const sample=pathSample(item.path,time);item.mesh.position.set(...sample.pos);item.mesh.rotation.y=sample.yaw;}else{const t=(time%4)*20;item.mesh.position.set(...item.origin.map((n,i)=>n+item.motion[i]*t) as Vec3);}}
        updateLogic(time);
      };
      r.animate(0);
      r.grid.position.y=r.bounds.isEmpty()?-.52:r.bounds.min.y-.025;r.grid.position.x=r.bounds.isEmpty()?0:r.bounds.getCenter(new THREE.Vector3()).x;r.grid.position.z=r.bounds.isEmpty()?0:r.bounds.getCenter(new THREE.Vector3()).z;
      const projectChanged=previousProject.current!==preview.project.id;previousProject.current=preview.project.id;if(projectChanged||(previousEmpty.current&&preview.project.blocks.length>0))r.fit();previousEmpty.current=preview.project.blocks.length===0;r.render();callbacks.current.onStats({visible:rendered,missing:[...missing],loading:false});
    })();
    return()=>{cancelled=true;loadedTextures.forEach(t=>t.dispose());};
  },[preview,layer]);
  useEffect(()=>{const r=runtime.current;if(!r)return;r.selection.visible=!!selected&&(layer===null||selected.pos[1]<=layer);if(selectionBox){const from=selectionBox.from.map((v,i)=>Math.min(v,selectionBox.to[i]));const to=selectionBox.from.map((v,i)=>Math.max(v,selectionBox.to[i]));r.selection.position.set((from[0]+to[0]+1)/2,(from[1]+to[1]+1)/2,(from[2]+to[2]+1)/2);r.selection.scale.set(to[0]-from[0]+1,to[1]-from[1]+1,to[2]-from[2]+1);r.selection.visible=true;}else if(selected){r.selection.position.set(selected.pos[0]+.5,selected.pos[1]+.5,selected.pos[2]+.5);r.selection.scale.set(1,1,1);}r.render();},[selected,selectionBox,layer]);
  return <div className="viewport-canvas"><div ref={host} className="webgl-host" hidden={!!error}/>{error&&<IsometricPreview ref={fallback} preview={preview} layer={layer} selected={selected} selectionBox={selectionBox} onSelect={onSelect} onStats={onStats}/>}</div>;
});
