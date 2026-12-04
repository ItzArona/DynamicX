import test from 'node:test';
import assert from 'node:assert/strict';
import { unzipSync } from 'fflate';
import { crc32c,logRecords,leveldbFiles,subchunk,exportWorld,nbtRoot,tag } from '../apps/server/src/world.js';
import { tgaToPng } from '../apps/server/src/png.js';
import { inflateSync } from 'node:zlib';
import type { Project } from '../apps/server/src/types.js';

// Independent framing catches writer layout mistakes; the shared CRC routine has a known-vector check below.
function readLog(log:Buffer){const records:Buffer[]=[],parts:Buffer[]=[];let at=0;while(at<log.length){const remain=32768-(at%32768);if(remain<7){at+=remain;continue;}const crc=log.readUInt32LE(at),len=log.readUInt16LE(at+4),type=log[at+6];at+=7;const payload=log.subarray(at,at+len);assert.equal(payload.length,len);const c=crc32c(Buffer.concat([Buffer.from([type]),payload]));assert.equal(crc,(((c>>>15)|(c<<17))+0xa282ead8)>>>0);at+=len;if(type===1)records.push(payload);else if(type===2)parts.push(payload);else if(type===3)parts.push(payload);else if(type===4){parts.push(payload);records.push(Buffer.concat(parts));parts.length=0;}else assert.fail('invalid record type');}assert.equal(parts.length,0);return records;}
test('LevelDB Castagnoli checksum known vector and fragmented WAL',()=>{
  assert.equal(crc32c(Buffer.from('123456789')),0xe3069283);
  const records=[Buffer.alloc(32760,0x31),Buffer.alloc(100000,0xab),Buffer.from('tail')];const decoded=readLog(logRecords(records));assert.deepEqual(decoded,records);
});
test('LevelDB database supplies CURRENT, version edit and real writebatch',()=>{
  const files=leveldbFiles([{key:Buffer.from('test'),value:Buffer.from('value')}]);assert.equal(Buffer.from(files['db/CURRENT']).toString(),'MANIFEST-000001\n');
  const [batch]=readLog(Buffer.from(files['db/000002.log']));assert.equal(batch.readBigUInt64LE(),1n);assert.equal(batch.readUInt32LE(8),1);assert.equal(batch[12],1);assert.equal(batch.subarray(14,18).toString(),'test');
  assert(Buffer.from(files['db/MANIFEST-000001']).includes(Buffer.from('leveldb.BytewiseComparator')));
});
test('subchunk coordinates use XZY order with signed negative section index',()=>{
  const data=subchunk([{pos:[-15,-63,-14],name:'minecraft:stone',states:{}}],-4,'1.20.12.01');
  assert.deepEqual([...data.subarray(0,4)],[9,1,252,2]);
  const index=(1<<8)|(2<<4)|1;for(let i=0;i<4096;i++){const word=data.readUInt32LE(4+Math.floor(i/32)*4);assert.equal((word>>>(i%32))&1,i===index?1:0);}
  assert.equal(data.readInt32LE(516),2);assert(data.includes(Buffer.from('minecraft:stone')));
});
test('world ZIP has database, valid level file and no redistributed textures',()=>{
  const p:Project={id:'test',name:'test',version:'1.26.0.2',createdAt:'',updatedAt:'',blocks:[{pos:[1,0,2],name:'minecraft:stone',states:{}}],entities:[],metadata:{}};
  const level=Buffer.concat([Buffer.from([10,0,0,0,4,0,0,0]),Buffer.from([10,0,0,0])]);
  const r=exportWorld(p,level,nbtRoot({format_version:tag('int',1)}),false),zip=unzipSync(r.bytes);
  assert.equal(r.chunkCount,1);assert.deepEqual(Buffer.from(zip['level.dat']),level);assert(zip['db/CURRENT']);assert(zip['dynamicx/structure.mcstructure']);assert(!Object.keys(zip).some(x=>x.includes('resource_packs')));
});
test('official TGA conversion preserves exact RGBA pixels',()=>{
  const tga=Buffer.alloc(18+8);tga[2]=2;tga.writeUInt16LE(2,12);tga.writeUInt16LE(1,14);tga[16]=32;tga[17]=32;tga.set([30,20,10,255,60,50,40,128],18);
  const png=tgaToPng(tga);let at=8;const ids:Buffer[]=[];while(at<png.length){const len=png.readUInt32BE(at),type=png.subarray(at+4,at+8).toString();if(type==='IDAT')ids.push(png.subarray(at+8,at+8+len));at+=12+len;}
  assert.deepEqual([...inflateSync(Buffer.concat(ids))],[0,10,20,30,255,40,50,60,128]);
});
