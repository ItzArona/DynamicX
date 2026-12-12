import {ProjectStore} from '../../apps/server/src/store.js';

const [data,id,phase]=process.argv.slice(2),store=new ProjectStore(data);
await store.init();const before=await store.get(id),after={...structuredClone(before),name:'interrupted edit'};
const target=store as unknown as {index:(id:string,history:unknown)=>Promise<void>};
const index=target.index.bind(store);
target.index=async(id,history)=>{if(phase==='index')await index(id,history);process.exit(73);};
await store.commit(before,after);
throw new Error('Crash fixture did not reach its failpoint');
