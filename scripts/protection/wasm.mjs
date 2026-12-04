export function stripWasmCustomSections(bytes) {
  if (!WebAssembly.validate(bytes)) throw new Error('Invalid Wasm module before stripping');
  const sections = [bytes.subarray(0, 8)];
  let offset = 8;
  while (offset < bytes.length) {
    const start = offset, id = bytes[offset++];
    let size = 0, shift = 0, byte;
    do {
      if (offset >= bytes.length || shift > 28) throw new Error('Invalid Wasm section length');
      byte = bytes[offset++];
      size += (byte & 0x7f) * 2 ** shift;
      shift += 7;
    } while (byte & 0x80);
    offset += size;
    if (offset > bytes.length) throw new Error('Truncated Wasm section');
    // Custom sections contain names, producers and debugging metadata; the ABI
    // and executable code live in standard sections and must remain byte-for-byte.
    if (id !== 0) sections.push(bytes.subarray(start, offset));
  }
  const stripped = Buffer.concat(sections);
  if (!WebAssembly.validate(stripped)) throw new Error('Invalid Wasm module after stripping');
  return stripped;
}
