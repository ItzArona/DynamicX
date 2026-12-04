import { readFile, writeFile } from 'node:fs/promises';

// Termux's ELF uses 16 KiB alignment. Moving code by postject's 4 KiB header
// insertion corrupts its relocations. Append a non-writable segment and relocate
// just the program-header table; every existing code/data address stays fixed.
export async function injectAndroidSea(executable, blob) {
  const original=await readFile(executable);
  if(original.subarray(0,4).toString('hex')!=='7f454c46'||original[4]!==2||original[5]!==1||original.readUInt16LE(18)!==183)throw new Error('Android SEA packaging requires AArch64 ELF64 little endian');
  const offset=Number(original.readBigUInt64LE(32)),entrySize=original.readUInt16LE(54),count=original.readUInt16LE(56);
  if(entrySize!==56||count<1||count>100)throw new Error('Unsupported ELF program headers');
  const headers=Array.from({length:count},(_,index)=>Buffer.from(original.subarray(offset+index*56,offset+(index+1)*56)));
  const load=headers.filter(header=>header.readUInt32LE(0)===1),phdr=headers.find(header=>header.readUInt32LE(0)===6),note=headers.find(header=>header.readUInt32LE(0)===4);
  if(!load.length||!phdr||!note||headers[0]!==phdr)throw new Error('ELF is missing the expected load/header/note segments');
  const alignment=Math.max(16384,...load.map(header=>Number(header.readBigUInt64LE(48))));
  const align=(number,boundary)=>Math.ceil(number/boundary)*boundary;
  // Bionic derives the ELF base as AT_PHDR - PT_PHDR.p_offset; equal file and
  // virtual offsets preserve that identity after moving the table.
  const address=align(Math.max(original.length,...load.map(header=>Number(header.readBigUInt64LE(16)+header.readBigUInt64LE(40)))),alignment),fileOffset=address;
  const oldNoteOffset=Number(note.readBigUInt64LE(8)),oldNoteLength=Number(note.readBigUInt64LE(32));
  const oldNotes=original.subarray(oldNoteOffset,oldNoteOffset+oldNoteLength),name=Buffer.from('NODE_SEA_BLOB\0'),newNote=Buffer.alloc(12+align(name.length,4)+align(blob.length,4));
  newNote.writeUInt32LE(name.length,0);newNote.writeUInt32LE(blob.length,4);name.copy(newNote,12);blob.copy(newNote,12+align(name.length,4));
  // Node's bundled postject callback assumes the first dl_iterate_phdr entry is
  // the executable. Bionic returns linker64 first. Replace only that recognized
  // callback with one that selects our exact relocated program-header table.
  // The fingerprint is deliberately strict: unknown Node builds fail packaging
  // instead of emitting a binary with a speculative machine-code patch.
  const words=values=>{const bytes=Buffer.alloc(values.length*4);values.forEach((value,index)=>bytes.writeUInt32LE(value>>>0,index*4));return bytes;};
  const fingerprint=words([0xd503245f,0xaa0003e8,0x52800020,0xad410101,0xad400d02,0xad010041,0xad000c42,0xd65f03c0]);
  const callbackAt=original.indexOf(fingerprint);
  const code=load.find(header=>header.readUInt32LE(4)&1&&callbackAt>=Number(header.readBigUInt64LE(8))&&callbackAt+fingerprint.length<=Number(header.readBigUInt64LE(8)+header.readBigUInt64LE(32)));
  if(callbackAt<0||original.indexOf(fingerprint,callbackAt+1)>=0||!code)throw new Error('Unrecognized Termux Node SEA callback; this Node build is not supported by the Android packager');
  const tableLength=(count+1)*56,stubAt=align(tableLength,16);
  // Bionic's callback ABI puts dl_phdr_info in x0 and the destination in x2.
  // Branch immediates and the address literal at byte 0x50 depend on this exact layout.
  const stub=words([
    0xd503245f, // Required landing pad when indirect-branch protection is enabled.
    0x79403009, // dlpi_phnum is a 16-bit field at byte 24.
    0x5280000a|((count+1)<<5), // The expected header count includes the appended PT_LOAD.
    0x6b0a013f,0x540001a1,
    0xf9400808,0xf9400909, // The first header is PT_PHDR; its p_vaddr identifies our relocated table.
    0x580001aa,0xeb0a013f,0x54000101,
    0xaa0003e8,0x52800020,0xad410101,0xad400d02,0xad010041,0xad000c42,0xd65f03c0, // Match Node's dl_phdr_info copy layout.
    0x52800000,0xd65f03c0,0xd503201f, // Zero keeps iteration going; padding aligns the address literal.
    0,0,
  ]);
  stub.writeBigUInt64LE(BigInt(address),80);
  const callbackAddress=Number(code.readBigUInt64LE(16))+callbackAt-Number(code.readBigUInt64LE(8));
  const branchWords=(address+stubAt-callbackAddress-4)/4;
  if(!Number.isInteger(branchWords)||branchWords<-(2**25)||branchWords>=2**25)throw new Error('Android SEA callback is outside the AArch64 branch range');
  const notesAt=align(stubAt+stub.length,4),length=notesAt+oldNotes.length+newNote.length;
  const setSegment=(header,type,flags,file,virtual,size,alignTo)=>{header.writeUInt32LE(type,0);header.writeUInt32LE(flags,4);for(const [at,value]of [[8,file],[16,virtual],[24,virtual],[32,size],[40,size],[48,alignTo]])header.writeBigUInt64LE(BigInt(value),at);};
  setSegment(phdr,6,4,fileOffset,address,tableLength,8);
  setSegment(note,4,4,fileOffset+notesAt,address+notesAt,oldNotes.length+newNote.length,4);
  const added=Buffer.alloc(56);setSegment(added,1,5,fileOffset,address,length,alignment);headers.push(added);
  const result=Buffer.alloc(fileOffset+length);original.copy(result);Buffer.concat(headers).copy(result,fileOffset);stub.copy(result,fileOffset+stubAt);oldNotes.copy(result,fileOffset+notesAt);newNote.copy(result,fileOffset+notesAt+oldNotes.length);
  result.writeUInt32LE((0x14000000|(branchWords&0x03ffffff))>>>0,callbackAt+4);
  result.writeBigUInt64LE(BigInt(fileOffset),32);result.writeUInt16LE(count+1,56);
  const fuse=Buffer.from('NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2:0'),fuseAt=result.indexOf(fuse);
  if(fuseAt<0||result.indexOf(fuse,fuseAt+1)>=0)throw new Error('Unique Node SEA fuse not found');
  result[fuseAt+fuse.length-1]=49;
  await writeFile(executable,result);
}
