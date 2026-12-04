// Eval workers keep the Rust engine in a separate thread without extracting any executable.
// Only the embedded WebAssembly module and JSON request/response buffers cross this boundary.
export const wasmWorkerSource = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const wasmModule = new WebAssembly.Module(workerData);
const api = new WebAssembly.Instance(wasmModule, {}).exports;
if (api.abi_version() !== 1) throw new Error('Unsupported DynamicX engine ABI');
parentPort.on('message', ({ id, payload }) => {
  let input = 0, length = 0, output = 0, outputLength = 0;
  try {
    const bytes = Buffer.from(payload, 'utf8'); length = bytes.length;
    if (length > api.max_input_bytes()) throw new Error('Engine request exceeds 128 MiB');
    input = api.alloc(length) >>> 0;
    if (!input) throw new Error('Cannot allocate engine input');
    new Uint8Array(api.memory.buffer, input, length).set(bytes);
    const packed = BigInt.asUintN(64, api.run(input, length));
    output = Number(packed >> 32n) >>> 0;
    outputLength = Number(packed & 0xffffffffn) >>> 0;
    if (!output || outputLength > 180000000 || output + outputLength > api.memory.buffer.byteLength) throw new Error('Invalid engine response');
    const answer = Buffer.from(new Uint8Array(api.memory.buffer, output, outputLength)).toString('utf8');
    parentPort.postMessage({ id, answer });
  } catch (error) {
    parentPort.postMessage({ id, error: error.message });
  } finally {
    if (input) api.dealloc(input, length);
    if (output) api.dealloc(output, outputLength);
  }
});
`;
