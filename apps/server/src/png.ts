import { deflateSync } from 'node:zlib';
export function crc32(bytes:Uint8Array):number {
  let crc=0xffffffff;
  for (const b of bytes) { crc^=b; for(let i=0;i<8;i++) crc=(crc>>>1)^((crc&1)?0xedb88320:0); }
  return (crc^0xffffffff)>>>0;
}
function chunk(name:string,data:Buffer) {
  const type=Buffer.from(name), head=Buffer.alloc(4),sum=Buffer.alloc(4);
  head.writeUInt32BE(data.length); sum.writeUInt32BE(crc32(Buffer.concat([type,data])));
  return Buffer.concat([head,type,data,sum]);
}
/** Lossless conversion only: all pixel values come from the supplied official TGA. */
export function tgaToPng(src:Buffer):Buffer {
  if(src.length<18) throw new Error('TGA header truncated');
  const id=src[0],type=src[2],w=src.readUInt16LE(12),h=src.readUInt16LE(14),depth=src[16],stride=depth/8;
  if(src[1]!==0||![2,10].includes(type)||![24,32].includes(depth)||w*h>16_777_216||!w||!h) throw new Error('Unsupported official TGA format');
  let at=18+id, pixel=0; const raw=Buffer.alloc(w*h*4);
  const write=(b:Buffer)=>{if(pixel>=w*h)throw new Error('Invalid TGA RLE size');raw[pixel*4]=b[2];raw[pixel*4+1]=b[1];raw[pixel*4+2]=b[0];raw[pixel*4+3]=stride===4?b[3]:255;pixel++;};
  const read=()=>{if(at+stride>src.length)throw new Error('TGA truncated');const p=src.subarray(at,at+stride);at+=stride;return p;};
  while(pixel<w*h){if(type===2)write(read());else{if(at>=src.length)throw new Error('TGA truncated');const packet=src[at++],n=(packet&127)+1;if(packet&128){const p=read();for(let i=0;i<n;i++)write(p);}else for(let i=0;i<n;i++)write(read());}}
  const scan=Buffer.alloc((w*4+1)*h),top=!!(src[17]&32),right=!!(src[17]&16);
  for(let y=0;y<h;y++) for(let x=0;x<w;x++){const a=((top?y:h-1-y)*w+(right?w-1-x:x))*4;raw.copy(scan,y*(w*4+1)+1+x*4,a,a+4);}
  const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(w);ihdr.writeUInt32BE(h,4);ihdr[8]=8;ihdr[9]=6;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),chunk('IDAT',deflateSync(scan)),chunk('IEND',Buffer.alloc(0))]);
}
