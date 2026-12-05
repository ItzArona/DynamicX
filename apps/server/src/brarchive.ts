// Bedrock archive v1 stores raw binary entries; offsets are relative to the content section.
export function brarchive(bytes: Buffer): {name:string;bytes:Buffer}[] {
  if(bytes.length<16||bytes.subarray(0,8).toString('hex')!=='7d2725b1a0527026'||bytes.readUInt32LE(12)!==1)throw new Error('Invalid Bedrock brarchive header');
  const count=bytes.readUInt32LE(8),base=16+count*256;
  if(count>50000||base>bytes.length)throw new Error('Invalid Bedrock brarchive table');
  const entries=[],names=new Set<string>();let total=0;
  for(let i=0;i<count;i++){
    const at=16+i*256,length=bytes[at];
    if(!length||length>247)throw new Error('Invalid brarchive filename length');
    const name=new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(at+1,at+1+length));
    if(!/^[a-zA-Z0-9_./-]+$/.test(name)||name.split('/').some(p=>!p||p==='.'||p==='..')||names.has(name))throw new Error('Unsafe or duplicate brarchive filename');
    names.add(name);const offset=bytes.readUInt32LE(at+248),size=bytes.readUInt32LE(at+252);
    if(size>64*1024*1024||(total+=size)>1024*1024*1024||offset+size>bytes.length-base)throw new Error('Invalid brarchive content range');
    // Empty manifest stubs declare filenames, not replacement content.
    if(size)entries.push({name,bytes:bytes.subarray(base+offset,base+offset+size)});
  }
  return entries;
}
