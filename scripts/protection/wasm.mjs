export function validateCompiledWasm(bytes) {
  if (!WebAssembly.validate(bytes)) throw new Error('Invalid compiled Wasm module');
  return bytes;
}
