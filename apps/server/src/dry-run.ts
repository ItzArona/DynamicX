import { randomUUID } from 'node:crypto';
import { keyOf,type Block,type Project,type Vec3 } from './types.js';
import { commandUsesEntities } from './store.js';

type Input={pos:Vec3;powered:boolean;tick:number};
const neighbors:Vec3[]=[[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[0,1,0],[0,-1,0]];
const horizontal=neighbors.slice(0,4);
const facing:Vec3[]=[[0,-1,0],[0,1,0],[0,0,-1],[0,0,1],[-1,0,0],[1,0,0]];
const add=(a:Vec3,b:Vec3):Vec3=>[a[0]+b[0],a[1]+b[1],a[2]+b[2]];
const neg=(a:Vec3):Vec3=>[-a[0],-a[1],-a[2]];
const isWire=(b?:Block)=>b?.name==='minecraft:redstone_wire';
const isRepeater=(b?:Block)=>!!b&&/:(?:unpowered|powered)_repeater$/.test(b.name);
const isCommand=(b?:Block)=>!!b&&/:(?:chain_|repeating_)?command_block$/.test(b.name);
const repeaterDirection=(b:Block)=>[[0,0,1],[-1,0,0],[0,0,-1],[1,0,0]][Number(b.states.direction??0)] as Vec3||[0,0,1];

export function dryRun(project:Project,args:{ticks:number;inputs:Input[]}){
  if(project.blocks.length>100000)throw new Error('dry-run supports at most 100000 blocks; split the circuit into a separate project');
  if(project.blocks.length*args.ticks>10_000_000)throw new Error('dry-run workload exceeded; reduce the circuit or tick count');
  const blocks=new Map(project.blocks.map(b=>[keyOf(b.pos),structuredClone(b)]));
  const unsupported=new Set<string>(),warnings=new Set<string>();
  const trace:any[]=[],commands:any[]=[],runId=randomUUID(),inputState=new Map<string,boolean>();
  const repeaters=new Map<string,{on:boolean;pending?:{at:number;on:boolean}}>();
  const lastPower=new Map<string,number>(),impulseHigh=new Set<string>(),nextCommand=new Map<string,number>();
  let traceTruncated=false,totalChanges=0,commandCount=0;
  const record=(event:any)=>{if(trace.length<10000)trace.push(event);else traceTruncated=true;};
  for(const b of blocks.values()){
    if(isRepeater(b))repeaters.set(keyOf(b.pos),{on:b.name==='minecraft:powered_repeater'});
    if(/piston|observer|comparator|redstone_torch|sculk|daylight_detector|tripwire|pressure_plate|hopper|dispenser|dropper|rail|tnt|water|lava/.test(b.name))unsupported.add(b.name);
    if(isWire(b)&&neighbors.some(d=>d[1]!==0&&isWire(blocks.get(keyOf(add(b.pos,d))))))unsupported.add('vertical redstone / slope connectivity');
  }
  for(const input of args.inputs){const b=blocks.get(keyOf(input.pos));if(!b||!/(?:lever|button|redstone_block)$/.test(b.name))throw new Error('dry-run inputs must target existing levers, buttons or redstone blocks');}
  warnings.add('Logic subset, not the official Bedrock runtime; no entity AI, chunk loading, random ticks, fluids, pistons, quasi-connectivity or complete command grammar.');
  warnings.add('Redstone supports planar wires, direct power, repeater delays and lamps only; no entity collisions, strong/weak power or automatic button release.');
  const parsePosition=(tokens:string[],origin:Vec3):Vec3=>{
    if(tokens.length!==3)throw new Error('Not enough coordinates');
    return tokens.map((s,i)=>{if(s.startsWith('^'))throw new Error('Local ^ coordinates are unsupported');const v=s.startsWith('~')?origin[i]+Number(s.slice(1)||0):Number(s);if(!Number.isInteger(v)||Math.abs(v)>30000000)throw new Error('Invalid command coordinates');return v;}) as Vec3;
  };
  const parseBlock=(token:string):{name:string;states:Block['states']}=>{
    const name=token.includes(':')?token:'minecraft:'+token;if(!/^minecraft:[a-z0-9_]+$/.test(name))throw new Error('Block arguments outside the simulation subset');return {name,states:{}};
  };
  const set=(p:Vec3,block:{name:string;states:Block['states']})=>{if(++totalChanges>1_000_000)throw new Error('dry-run exceeded 1000000 command mutations');if(block.name==='minecraft:air')blocks.delete(keyOf(p));else blocks.set(keyOf(p),{pos:p,...block});};
  const execute=(raw:string,origin:Vec3,depth=0):{success:boolean;message:string}=>{
    if(depth>16)throw new Error('execute nesting too deep');
    const tokens=raw.trim().replace(/^\//,'').split(/\s+/),cmd=tokens.shift()?.toLowerCase();
    if(commandUsesEntities(raw)){
      unsupported.add('entity command: '+raw);return {success:false,message:'Entity command detected; the simulation subset does not execute entity operations'};
    }
    if(cmd==='say')return {success:true,message:tokens.join(' ')};
    if(cmd==='setblock'){
      if(tokens.length<4||tokens.length>5||tokens[4]&&!['replace','keep'].includes(tokens[4]))throw new Error('setblock supports coordinates, ID and replace/keep only');
      const p=parsePosition(tokens.slice(0,3),origin),b=parseBlock(tokens[3]);if(tokens[4]==='keep'&&blocks.has(keyOf(p)))return {success:false,message:'Position occupied'};set(p,b);return {success:true,message:'Placed '+keyOf(p)};
    }
    if(cmd==='fill'){
      if(tokens.length!==7)throw new Error('fill supports two corners and a block ID only');
      const a=parsePosition(tokens.slice(0,3),origin),b=parsePosition(tokens.slice(3,6),origin),block=parseBlock(tokens[6]);
      const lo=a.map((n,i)=>Math.min(n,b[i])),hi=a.map((n,i)=>Math.max(n,b[i]));if(lo.reduce((v,n,i)=>v*(hi[i]-n+1),1)>32768)throw new Error('Simulated fill volume exceeds 32768');
      for(let x=lo[0];x<=hi[0];x++)for(let y=lo[1];y<=hi[1];y++)for(let z=lo[2];z<=hi[2];z++)set([x,y,z],block);return {success:true,message:'Region filled'};
    }
    if(cmd==='testforblock'){
      if(tokens.length!==4)throw new Error('testforblock supports a position and block ID only');const p=parsePosition(tokens.slice(0,3),origin),name=parseBlock(tokens[3]).name;
      const success=(blocks.get(keyOf(p))?.name||'minecraft:air')===name;return {success,message:success?'Block matches':'Block does not match'};
    }
    if(cmd==='execute'&&['if','unless'].includes(tokens[0])&&tokens[1]==='block'&&tokens[6]==='run'){
      const p=parsePosition(tokens.slice(2,5),origin),match=(blocks.get(keyOf(p))?.name||'minecraft:air')===parseBlock(tokens[5]).name,success=tokens[0]==='if'?match:!match;
      return success?execute(tokens.slice(7).join(' '),origin,depth+1):{success:false,message:'execute condition not met'};
    }
    unsupported.add('command: '+raw);return {success:false,message:'Command outside the simulation subset'};
  };
  for(let tick=0;tick<args.ticks;tick++){
    for(const input of args.inputs)if(input.tick===tick)inputState.set(keyOf(input.pos),input.powered);
    for(const state of repeaters.values())if(state.pending&&state.pending.at<=tick){state.on=state.pending.on;state.pending=undefined;}
    const power=new Map<string,number>(),queue:{pos:Vec3;power:number}[]=[];
    const inject=(p:Vec3,level:number)=>{const key=keyOf(p);if(level>(power.get(key)||0)){power.set(key,level);if(isWire(blocks.get(key)))queue.push({pos:p,power:level});}};
    for(const b of blocks.values()){
      const k=keyOf(b.pos),source=b.name==='minecraft:redstone_block'||/(?:lever|button)$/.test(b.name);
      const active=inputState.has(k)?inputState.get(k):b.name==='minecraft:redstone_block'||b.states.open_bit===true||b.states.open_bit===1||b.states.button_pressed_bit===true||b.states.button_pressed_bit===1;
      if(source&&active){power.set(k,15);for(const d of neighbors)inject(add(b.pos,d),15);}
      if(isRepeater(b)&&repeaters.get(k)?.on)inject(add(b.pos,repeaterDirection(b)),15);
    }
    for(let i=0;i<queue.length;i++){const item=queue[i];if(item.power<2)continue;for(const d of horizontal){const at=add(item.pos,d);inject(at,item.power-1);}}
    for(const b of blocks.values()){
      const k=keyOf(b.pos),level=power.get(k)||0;
      if(isRepeater(b)){
        const state=repeaters.get(k)||{on:false};repeaters.set(k,state);
        const dir=repeaterDirection(b),back=add(b.pos,neg(dir)),backBlock=blocks.get(keyOf(back));
        const powered=(power.get(keyOf(back))||0)>0&&(isWire(backBlock)||backBlock?.name==='minecraft:redstone_block'||!!backBlock&&/(lever|button)$/.test(backBlock.name)||isRepeater(backBlock));
        const left:Vec3=[dir[2],0,-dir[0]];if([left,neg(left)].some(d=>isRepeater(blocks.get(keyOf(add(b.pos,d))))))unsupported.add('repeater side locking');
        if(powered===state.on)state.pending=undefined;else if(!state.pending||state.pending.on!==powered)state.pending={on:powered,at:tick+(Number(b.states.repeater_delay??0)+1)*2};
      }
      if(isWire(b)||/redstone_lamp|repeater/.test(b.name)){
        const out=isRepeater(b)?(repeaters.get(k)?.on?15:0):level;
        if(lastPower.get(k)!==out){record({tick,pos:b.pos,block:b.name,power:out});lastPower.set(k,out);}
      }
    }
    const runBlock=(b:Block,previousSuccess:boolean,chain=false):boolean=>{
      const key=keyOf(b.pos),nbt=b.nbt||{},conditional=!!b.states.conditional_bit;
      if(conditional&&!previousSuccess){record({tick,pos:b.pos,event:'conditional_skip'});return false;}
      const delay=Number(nbt.TickDelay?.value||0);
      if(chain&&delay>0){unsupported.add('delayed chain command block');return false;}
      if(++commandCount>10000)throw new Error('dry-run exceeded 10000 command executions');
      const command=String(nbt.Command?.value||'');let result:{success:boolean;message:string};
      try{result=execute(command,b.pos);}catch(e){unsupported.add('command: '+command);result={success:false,message:(e as Error).message};}
      commands.push({tick,pos:b.pos,command,...result});record({tick,pos:b.pos,event:'command',...result});nextCommand.set(key,tick+Math.max(1,delay));return result.success;
    };
    for(const b of [...blocks.values()].filter(b=>isCommand(b)&&b.name!=='minecraft:chain_command_block')){
      const k=keyOf(b.pos),active=!!b.nbt?.auto?.value||(power.get(k)||0)>0,repeat=b.name==='minecraft:repeating_command_block';
      if(!active){impulseHigh.delete(k);nextCommand.delete(k);continue;}
      if(!repeat&&impulseHigh.has(k))continue;
      if(!nextCommand.has(k)){const delay=Number(b.nbt?.TickDelay?.value||0);nextCommand.set(k,tick+(b.nbt?.ExecuteOnFirstTick?.value?0:delay));}
      if(tick<nextCommand.get(k)!)continue;
      impulseHigh.add(k);if(b.states.conditional_bit)unsupported.add('conditional root command block predecessor');
      let success=runBlock(b,!b.states.conditional_bit),cursor=b;const visited=new Set<string>([k]);
      for(let depth=0;depth<256;depth++){
        const dir=facing[Number(cursor.states.facing_direction??5)]||facing[5],next=blocks.get(keyOf(add(cursor.pos,dir)));
        if(next?.name!=='minecraft:chain_command_block')break;const nk=keyOf(next.pos);if(visited.has(nk)){unsupported.add('cyclic command chain');break;}visited.add(nk);
        if(!next.nbt?.auto?.value&&!(power.get(nk)||0))break;success=runBlock(next,success,true);cursor=next;
        if(depth===255)unsupported.add('command chain exceeds 256 blocks');
      }
    }
  }
  if(traceTruncated)warnings.add('Trace reached 10000 entries; later events were truncated.');
  return {runId,projectId:project.id,createdAt:new Date().toISOString(),fidelity:'subset',authoritative:false,status:unsupported.size?'incomplete':'completed',ticks:args.ticks,simulatedTicks:args.ticks,unsupported:[...unsupported],warnings:[...warnings],trace,commands,traceTruncated,summary:{commandsExecuted:commands.length,commandsSucceeded:commands.filter(x=>x.success).length,blockChanges:totalChanges,finalBlockCount:blocks.size},finalPower:[...lastPower].map(([pos,power])=>({pos:pos.split(',').map(Number),power})),verification:'Perform final acceptance in the specified Minecraft version.'};
}
