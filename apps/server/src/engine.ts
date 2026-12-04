import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Project } from './types.js';
import { Worker } from 'node:worker_threads';
import { embedded, embeddedAsset } from './runtime.js';
import { wasmWorkerSource } from './wasm-worker.js';

export interface EngineResult { ok: boolean; result?: any; project?: Project; error?: string }
interface PendingCall { resolve:(x:EngineResult)=>void; reject:(e:Error)=>void; timer:NodeJS.Timeout }
type EngineTransport = {kind:'wasm'; worker:Worker}|{kind:'native'; child:ChildProcessWithoutNullStreams};
interface EngineInstance { transport:EngineTransport; pending:Map<string,PendingCall>; stopped:boolean }

export class Engine {
  private instance?: EngineInstance;
  constructor(private root: string) {}
  private stop(instance:EngineInstance,error:Error) {
    if(instance.stopped)return;
    instance.stopped=true;
    // Detach before rejecting: the next promise continuation may immediately retry.
    // Late events can only reach this instance's requests, never a replacement's.
    if(this.instance===instance)this.instance=undefined;
    for(const task of instance.pending.values()){clearTimeout(task.timer);task.reject(error);}
    instance.pending.clear();
    if(instance.transport.kind==='wasm')void instance.transport.worker.terminate();
    else instance.transport.child.kill();
  }
  private start():EngineInstance {
    const wasmPath=process.env.DYNAMICX_ENGINE_WASM;
    let transport:EngineTransport;
    if(embedded||wasmPath){
      const bytes=embedded?embeddedAsset('engine.wasm'):readFileSync(wasmPath!);
      if(!bytes)throw new Error('程序内缺少 Rust WebAssembly 引擎');
      transport={kind:'wasm',worker:new Worker(wasmWorkerSource,{eval:true,workerData:bytes})};
    }else{
      const suffix=process.platform==='win32'?'.exe':'';
      const binary = process.env.DYNAMICX_ENGINE || [join(this.root,'target/release/dynamicx-engine'+suffix),join(this.root,'target/debug/dynamicx-engine'+suffix)].find(existsSync);
      if (!binary) throw new Error('Rust 引擎尚未编译，请先运行 npm run build:engine');
      transport={kind:'native',child:spawn(binary,[],{stdio:['pipe','pipe','pipe']})};
    }
    const instance:EngineInstance={transport,pending:new Map(),stopped:false};this.instance=instance;
    const fail=(error:Error)=>this.stop(instance,error);
    if(transport.kind==='wasm'){
      const {worker}=transport;
      worker.on('message',({id,answer,error}:{id:string;answer?:string;error?:string})=>{
        const task=instance.pending.get(id);if(!task||instance.stopped)return;
        try{
          if(error)throw new Error(error);
          const result=JSON.parse(answer!);clearTimeout(task.timer);instance.pending.delete(id);task.resolve(result);
        }catch(e){fail(e as Error);}
      });
      worker.on('error',fail);worker.on('exit',code=>fail(new Error(`Rust WebAssembly 引擎退出 (${code})`)));return instance;
    }
    const {child}=transport;let buffer='';
    child.stdout.setEncoding('utf8');
    child.stdin.on('error',fail);
    child.stderr.on('data', b => process.stderr.write(b));
    child.stdout.on('data', (chunk:string) => {
      if(instance.stopped)return;
      buffer += chunk;
      if (buffer.length > 180_000_000) { fail(new Error('Rust 引擎响应超过限制')); return; }
      let at: number;
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0,at); buffer = buffer.slice(at+1);
        try {
          const answer = JSON.parse(line), task = instance.pending.get(answer.id);
          if (task) { clearTimeout(task.timer); instance.pending.delete(answer.id); task.resolve(answer); }
        } catch(e) { fail(e as Error); return; }
      }
    });
    child.on('error',fail);
    child.on('exit',code=>fail(new Error(`Rust 引擎退出 (${code})`)));
    return instance;
  }
  async call(op:string, project?:Project, args:Record<string,any> = {}):Promise<EngineResult> {
    const id = randomUUID();
    const payload = JSON.stringify({id,op,project,args})+'\n';
    if (Buffer.byteLength(payload)>128*1024*1024) throw new Error('引擎请求超过 128 MiB 限制');
    const instance=this.instance??this.start();
    const answer = await new Promise<EngineResult>((resolve,reject)=>{
      const timer = setTimeout(()=>{if(instance.pending.has(id))this.stop(instance,new Error('引擎操作超时'));},120_000);
      instance.pending.set(id,{resolve,reject,timer});
      try{
        if(instance.transport.kind==='wasm')instance.transport.worker.postMessage({id,payload});
        else instance.transport.child.stdin.write(payload,e=>{if(e)this.stop(instance,e);});
      }catch(e){this.stop(instance,e as Error);}
    });
    if (!answer.ok) throw new Error(answer.error || '引擎操作失败');
    return answer;
  }
  close() { if(this.instance)this.stop(this.instance,new Error('Rust 引擎已关闭')); }
}
