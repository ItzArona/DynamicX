import { fileURLToPath } from 'node:url';
import { resolve,join } from 'node:path';
import { Service } from './service.js';
import { createHttp } from './http.js';
import { startMcp } from './mcp.js';

const root=resolve(process.env.MCBUILD_ROOT||fileURLToPath(new URL('../../../',import.meta.url)));
const data=resolve(process.env.MCBUILD_DATA||join(root,'.mcbuild'));
const port=Number(process.env.MCBUILD_PORT||4173);
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('MCBUILD_PORT 必须在 1024..65535');
const stdio=process.argv.includes('--stdio');
const base=`http://127.0.0.1:${port}`;
let service:Service|undefined,server:ReturnType<typeof createHttp>|undefined;
let call:(name:string,args:unknown)=>Promise<any>;
let existing:any;
try{const r=await fetch(base+'/api/status',{signal:AbortSignal.timeout(1500)});if(r.ok)existing=await r.json();}catch{}
if(existing){
  if(existing.name!=='mcbuild-mcp'||existing.root!==root)throw new Error('端口已被其他服务占用，请修改 MCBUILD_PORT');
  if(!stdio){process.stderr.write(`MCBuild 已在 ${base} 运行\n`);process.exit(0);}
  const session=await (await fetch(base+'/api/session')).json() as {token:string};
  call=async(name,args)=>{const r=await fetch(base+'/api/tools/'+encodeURIComponent(name),{method:'POST',headers:{'Content-Type':'application/json','X-MCBuild-UI':session.token},body:JSON.stringify(args)});const response=await r.json() as any;if(!r.ok)throw new Error(response.error||'服务调用失败');return response;};
}else{
  service=new Service(root,data,port);server=createHttp(service);
  // Reserve the port before loading resources, preventing two stdio clients from writing separate stores.
  await new Promise<void>((res,rej)=>{server!.once('error',rej);server!.listen(port,'127.0.0.1',()=>res());});
  await service.init();call=(name,args)=>service!.call(name,args);
  process.stderr.write(`MCBuild WebUI: ${base}\n55 MCP tools · 数据目录 ${data}\n`);
}
const shutdown=()=>{service?.close();server?.close();server?.closeAllConnections();process.exit(0);};
process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
if(stdio){const mcp=await startMcp(call,port);mcp.server.onclose=shutdown;process.stdin.on('end',shutdown);}
