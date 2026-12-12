import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib';
import { createPayloadAccessor, openPayload, packPayload, PAYLOAD_FORMAT, PAYLOAD_MAGIC, PAYLOAD_LIMITS } from '../scripts/protection/payload.mjs';
import { validateCompiledWasm } from '../scripts/protection/wasm.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const files = () => new Map([
  ['app.cjs', Buffer.from('module.exports = "test";')],
  ['engine.wasm', Buffer.from('0061736d01000000', 'hex')],
  ['web/index.html', Buffer.from('<title>DynamicX</title>')],
  ['web/assets/app.js', Buffer.from('console.log("DynamicX");')],
  ['legal/LICENSE', Buffer.from('Original project license')],
  ['legal/THIRD-PARTY-NOTICES.txt', Buffer.from('Complete third-party notices')],
]);

// An independent producer exercises validation of archives the builder would not emit.
function envelope(archive) {
  const payload = Buffer.concat([PAYLOAD_MAGIC, brotliCompressSync(Buffer.from(JSON.stringify(archive)))]);
  return { payload, sha256: hash(payload) };
}
const entry = (name = 'app.cjs') => ({ name, size: 1, data: 'YQ==', sha256: hash(Buffer.from('a')) });

test('compressed payload preserves every asset and is deterministic without keys', () => {
  const first = packPayload(files()), second = packPayload(new Map([...files()].reverse()));
  assert.deepEqual(openPayload(first.payload, first), files());
  assert.deepEqual(first, second);
  assert.deepEqual(Object.keys(first).sort(), ['payload', 'sha256']);
  const archive = JSON.parse(brotliDecompressSync(first.payload.subarray(PAYLOAD_MAGIC.length)));
  assert.equal(archive.format, PAYLOAD_FORMAT);
  assert.equal(Buffer.from(archive.files.find(value => value.name === 'app.cjs').data, 'base64').toString(), files().get('app.cjs').toString());
});

test('asset accessor returns independent Buffer copies for app, engine, web and legal assets', () => {
  const packed = packPayload(files());
  const accessor = createPayloadAccessor(openPayload(packed.payload, packed));
  assert(Object.isFrozen(accessor));
  for (const [name, original] of files()) {
    const first = accessor.get(name), second = accessor.get(name);
    assert(Buffer.isBuffer(first));assert.deepEqual(first, original);assert.notEqual(first, second);
    first.fill(0);
    assert.deepEqual(accessor.get(name), original);
  }
  assert.equal(accessor.get('missing'), undefined);
});

test('corruption, truncation and missing or wrong SHA-256 digests fail verification', () => {
  const packed = packPayload(files());
  for (const offset of [0, PAYLOAD_MAGIC.length, Math.floor(packed.payload.length / 2), packed.payload.length - 1]) {
    const payload = Buffer.from(packed.payload);payload[offset] ^= 1;
    assert.throws(() => openPayload(payload, packed));
  }
  for (const size of [0, PAYLOAD_MAGIC.length, packed.payload.length - 1]) assert.throws(() => openPayload(packed.payload.subarray(0, size), packed));
  for (const expected of [undefined, {}, { sha256: 'x' }, { sha256: '0'.repeat(64) }]) assert.throws(() => openPayload(packed.payload, expected), /integrity/);
  const wrongMagic = Buffer.from(packed.payload);wrongMagic[0] ^= 1;
  assert.throws(() => openPayload(wrongMagic, { sha256: hash(wrongMagic) }), /Invalid payload/);
});

test('archives reject unsafe names, source maps, duplicates and bad metadata', () => {
  const archives = [
    { format: 1, files: [] }, { format: PAYLOAD_FORMAT, files: [entry(), entry()] },
    ...['../app.cjs', '/app.cjs', 'web//index.html', 'web/./index.html', 'web/a.map', 'web/a.MAP', 'C:/app.cjs', 'web\\index.html', 'web/a\u0000.js'].map(name => ({ format: PAYLOAD_FORMAT, files: [entry(name)] })),
    ...[{ size: 2 }, { size: -1 }, { data: 'Yg==' }, { data: 'YR==' }, { sha256: '0'.repeat(64) }, { sha256: null }].map(change => ({ format: PAYLOAD_FORMAT, files: [{ ...entry(), ...change }] })),
  ];
  for (const archive of archives) {
    const packed = envelope(archive);
    assert.throws(() => openPayload(packed.payload, packed));
  }
  assert.throws(() => packPayload(new Map([['../app.cjs', Buffer.from('a')]])), /name/);
});

test('archive limits cap packed bytes, expansion and file count', () => {
  const packed = packPayload(files());
  assert.throws(() => openPayload(packed.payload, packed, { packed: packed.payload.length - 1 }));
  assert.throws(() => openPayload(packed.payload, packed, { expanded: 32 }));
  assert.throws(() => openPayload(packed.payload, packed, { files: 1 }));
  for (const value of [Infinity, 0, -1, 1.5, PAYLOAD_LIMITS.expanded + 1]) assert.throws(() => openPayload(packed.payload, packed, { expanded: value }));
  const excessive = envelope({ format: PAYLOAD_FORMAT, files: Array.from({ length: 513 }, (_, index) => entry(`file-${index}`)) });
  assert.throws(() => openPayload(excessive.payload, excessive));
});

test('Wasm validation and payload packaging preserve exact compiled bytes including metadata', async () => {
  const module = Buffer.from('0061736d010000000105016000017f03020100070501016600000a06010400412a0b', 'hex');
  const metadata = Buffer.from('nameprivate-info');
  const custom = Buffer.concat([Buffer.from([0, metadata.length + 1, 4]), metadata]);
  const compiled = Buffer.concat([module, custom]), original = Buffer.from(compiled);
  const validated = validateCompiledWasm(compiled);
  assert.equal(validated, compiled);
  assert.deepEqual(compiled, original);
  const assets = files();assets.set('engine.wasm', validated);
  const packed = packPayload(assets), unpacked = openPayload(packed.payload, packed).get('engine.wasm');
  assert.deepEqual(unpacked, original);
  assert.equal(hash(unpacked), hash(original));
  const archive = JSON.parse(brotliDecompressSync(packed.payload.subarray(PAYLOAD_MAGIC.length)));
  assert.equal(archive.files.find(value => value.name === 'engine.wasm').sha256, hash(original));
  assert.equal((await WebAssembly.instantiate(unpacked)).instance.exports.f(), 42);
  const sections = WebAssembly.Module.customSections(new WebAssembly.Module(unpacked), 'name');
  assert.equal(sections.length, 1);
  assert.deepEqual(Buffer.from(sections[0]), Buffer.from('private-info'));
  assert.throws(() => validateCompiledWasm(compiled.subarray(0, -1)), /Invalid compiled Wasm/);
  assert.throws(() => validateCompiledWasm(Buffer.from('not Wasm')), /Invalid compiled Wasm/);
});
