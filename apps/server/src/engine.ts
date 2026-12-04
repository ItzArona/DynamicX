import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Project } from './types.js';

export interface EngineResult { ok: boolean; result?: any; project?: Project; error?: string }
export class Engine {
  private process?: ChildProcessWithoutNullStreams;
  private pending = new Map<string, {resolve:(x:EngineResult)=>void; reject:(e:Error)=>void; timer:NodeJS.Timeout}>();
  private buffer = '';
  constructor(private root: string) {}
  private start() {
    const binary = process.env.MCBUILD_ENGINE || [join(this.root,'target/release/mcbuild-engine'),join(this.root,'target/debug/mcbuild-engine')].find(existsSync);
    if (!binary) throw new Error('Rust 引擎尚未编译，请先运行 npm run build:engine');
    const child = spawn(binary, [], {stdio:['pipe','pipe','pipe']});
    this.process = child;
    child.stdout.setEncoding('utf8');
    child.stderr.on('data', b => process.stderr.write(b));
    child.stdout.on('data', (chunk:string) => {
      this.buffer += chunk;
      if (this.buffer.length > 180_000_000) { child.kill(); return; }
      let at: number;
      while ((at = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0,at); this.buffer = this.buffer.slice(at+1);
        try {
          const answer = JSON.parse(line), task = this.pending.get(answer.id);
          if (task) { clearTimeout(task.timer); this.pending.delete(answer.id); task.resolve(answer); }
        } catch { child.kill(); }
      }
    });
    const fail = (e:Error) => {
      if (this.process === child) this.process = undefined;
      this.buffer = '';
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(e); }
      this.pending.clear();
    };
    child.on('error',fail);
    child.on('exit',code=>fail(new Error(`Rust 引擎退出 (${code})`)));
  }
  async call(op:string, project?:Project, args:Record<string,any> = {}):Promise<EngineResult> {
    if (!this.process) this.start();
    const id = randomUUID();
    const payload = JSON.stringify({id,op,project,args})+'\n';
    if (Buffer.byteLength(payload)>128*1024*1024) throw new Error('引擎请求超过 128 MiB 限制');
    const answer = await new Promise<EngineResult>((resolve,reject)=>{
      const timer = setTimeout(()=>{this.pending.delete(id); reject(new Error('引擎操作超时')); this.process?.kill();},120_000);
      this.pending.set(id,{resolve,reject,timer});
      this.process!.stdin.write(payload, e=>{if(e){clearTimeout(timer);this.pending.delete(id);reject(e);}});
    });
    if (!answer.ok) throw new Error(answer.error || '引擎操作失败');
    return answer;
  }
  close() { this.process?.kill(); }
}
