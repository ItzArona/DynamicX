import test from 'node:test';
import assert from 'node:assert/strict';
import { dryRun } from '../apps/server/src/dry-run.js';
import { requiresEntityPermission,commandUsesEntities } from '../apps/server/src/store.js';
import { catalog } from '../apps/server/src/catalog.js';
import { tag } from '../apps/server/src/world.js';
import type { Project,Block,Vec3 } from '../apps/server/src/types.js';
const block=(pos:Vec3,name:string,states:Block['states']={},nbt?:Block['nbt']):Block=>({pos,name:'minecraft:'+name,states,nbt});
const project=(blocks:Block[]):Project=>({id:'00000000-0000-4000-8000-000000000000',name:'test',version:'1.26.0.2',createdAt:'',updatedAt:'',blocks,entities:[],metadata:{}});

test('57 tools expose bounded schemas and prompt-only entity policy',()=>{
  assert.equal(catalog.length,57);assert.equal(new Set(catalog.map(t=>t.name)).size,57);
  assert(!catalog.some(t=>/authoriz/.test(t.name)));
  assert(!catalog.find(t=>t.name==='block_set')!.schema.safeParse({projectId:'00000000-0000-4000-8000-000000000000',pos:[0,0,0],block:{name:'minecraft:stone'},entityAuthorized:true}).success);
});
test('wire propagation attenuates and does not mutate source project',()=>{
  const p=project([block([0,0,0],'lever'),...Array.from({length:4},(_,i)=>block([i+1,0,0],'redstone_wire')),block([5,0,0],'redstone_lamp')]),before=JSON.stringify(p);
  const r=dryRun(p,{ticks:4,inputs:[{pos:[0,0,0],powered:true,tick:1},{pos:[0,0,0],powered:false,tick:3}]});
  assert(r.trace.some(e=>e.tick===1&&e.pos[0]===5&&e.power===11));
  assert(r.trace.some(e=>e.tick===3&&e.pos[0]===5&&e.power===0));
  assert.equal(r.authoritative,false);assert.equal(JSON.stringify(p),before);
});
test('repeater waits two game ticks before powering its output',()=>{
  const p=project([block([0,0,0],'redstone_block'),block([1,0,0],'redstone_wire'),block([2,0,0],'unpowered_repeater',{direction:3,repeater_delay:0}),block([3,0,0],'redstone_wire')]);
  const r=dryRun(p,{ticks:4,inputs:[]});
  assert(r.trace.some(e=>e.pos[0]===3&&e.tick===0&&e.power===0));
  assert(r.trace.some(e=>e.pos[0]===3&&e.tick===2&&e.power===15));
});
test('conditional command chains observe previous command success',()=>{
  const p=project([
    block([0,0,0],'command_block',{facing_direction:5},{Command:tag('string','testforblock 8 0 0 stone'),auto:tag('byte',1)}),
    block([1,0,0],'chain_command_block',{facing_direction:5,conditional_bit:true},{Command:tag('string','setblock 9 0 0 gold_block'),auto:tag('byte',1)})
  ]);
  const no=dryRun(p,{ticks:2,inputs:[]});assert.equal(no.commands.length,1);assert.equal(no.summary.blockChanges,0);
  p.blocks.push(block([8,0,0],'stone'));const yes=dryRun(p,{ticks:2,inputs:[]});assert.equal(yes.commands.length,2);assert.equal(yes.summary.blockChanges,1);
});
test('unknown physics and commands mark report incomplete',()=>{
  const p=project([block([0,0,0],'piston'),block([2,0,0],'command_block',{}, {Command:tag('string','weather rain'),auto:tag('byte',1)})]);
  const r=dryRun(p,{ticks:1,inputs:[]});assert.equal(r.status,'incomplete');assert(r.unsupported.some(x=>x.includes('piston')));assert(r.unsupported.some(x=>x.includes('weather')));
});
test('entity warnings recognize raw commands and nested typed NBT',()=>{
  assert(commandUsesEntities('execute as @e run say hello'));assert(commandUsesEntities('/summon pig ~ ~ ~'));assert(commandUsesEntities('tp Steve 0 0 0'));
  assert(!commandUsesEntities('setblock 0 0 0 stone'));assert(requiresEntityPermission({nested:{Occupants:tag('list',[])}}));
  assert(requiresEntityPermission({nbt:{Command:tag('string','summon minecraft:pig')}}));
});
