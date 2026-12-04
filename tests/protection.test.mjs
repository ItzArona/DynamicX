import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { brotliCompressSync } from 'node:zlib';
import { openPayload, sealPayload, PAYLOAD_MAGIC } from '../scripts/protection/payload.mjs';
import { stripWasmCustomSections } from '../scripts/protection/wasm.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const files = () => new Map([['app.cjs', Buffer.from('module.exports = "测试";')], ['web/index.html', Buffer.from('<title>DynamicX</title>')]]);

// An independent producer exercises archive validation beyond the normal builder,
// including authenticated but invalid contents that the builder would never emit.
function envelope(archive) {
  const key = randomBytes(32), nonce = randomBytes(12), pair = generateKeyPairSync('ed25519');
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(PAYLOAD_MAGIC);
  const encrypted = Buffer.concat([cipher.update(brotliCompressSync(Buffer.from(JSON.stringify(archive)))), cipher.final()]);
  const prefix = Buffer.concat([PAYLOAD_MAGIC, nonce, cipher.getAuthTag()]);
  const payload = Buffer.concat([prefix, sign(null, Buffer.concat([prefix, encrypted]), pair.privateKey), encrypted]);
  return { payload, key, sha256: hash(payload), publicKey: pair.publicKey.export({ format: 'der', type: 'spki' }) };
}
const entry = (name = 'app.cjs') => ({ name, size: 1, data: 'YQ==', sha256: hash(Buffer.from('a')) });

test('protected payload preserves bytes and randomizes each build', () => {
  const first = sealPayload(files()), second = sealPayload(files());
  assert.deepEqual(openPayload(first.payload, first), files());
  assert.notDeepEqual(first.payload, second.payload);
  assert.equal(first.payload.includes(Buffer.from('module.exports')), false);
  assert.equal('privateKey' in first, false);
});

test('corruption, truncation, replaced digests and wrong keys fail authentication', () => {
  const sealed = sealPayload(files());
  for (const offset of [0, 8, 20, 36, sealed.payload.length - 1]) {
    const payload = Buffer.from(sealed.payload);payload[offset] ^= 1;
    assert.throws(() => openPayload(payload, sealed));
    assert.throws(() => openPayload(payload, { ...sealed, sha256: hash(payload) }));
  }
  for (const size of [0, 8, 99, sealed.payload.length - 1]) assert.throws(() => openPayload(sealed.payload.subarray(0, size), sealed));
  assert.throws(() => openPayload(sealed.payload, { ...sealed, key: randomBytes(32) }));
  assert.throws(() => openPayload(sealed.payload, { ...sealed, publicKey: sealPayload(files()).publicKey }));
});

test('authenticated archives reject unsafe names, maps, duplicates and bad metadata', () => {
  const archives = [
    { format: 2, files: [] }, { format: 1, files: [entry(), entry()] },
    ...['../app.cjs', '/app.cjs', 'web//index.html', 'web/./index.html', 'web/a.map', 'C:/app.cjs'].map(name => ({ format: 1, files: [entry(name)] })),
    ...[{ size: 2 }, { size: -1 }, { data: 'Yg==' }, { data: 'YR==' }, { sha256: '0'.repeat(64) }].map(change => ({ format: 1, files: [{ ...entry(), ...change }] })),
  ];
  for (const archive of archives) {
    const sealed = envelope(archive);
    assert.throws(() => openPayload(sealed.payload, sealed));
  }
});

test('archive limits cap packed bytes, expansion and file count', () => {
  const sealed = sealPayload(files());
  assert.throws(() => openPayload(sealed.payload, sealed, { packed: sealed.payload.length - 1 }));
  assert.throws(() => openPayload(sealed.payload, sealed, { expanded: 32 }));
  assert.throws(() => openPayload(sealed.payload, sealed, { files: 1 }));
  assert.throws(() => openPayload(sealed.payload, sealed, { expanded: Infinity }));
  const excessive = envelope({ format: 1, files: Array.from({ length: 513 }, (_, index) => entry(`file-${index}`)) });
  assert.throws(() => openPayload(excessive.payload, excessive));
});

test('Wasm stripping removes metadata while retaining executable exports', async () => {
  const module = Buffer.from('0061736d010000000105016000017f03020100070501016600000a06010400412a0b', 'hex');
  const custom = Buffer.concat([Buffer.from([0, 17, 4]), Buffer.from('nameprivate-info')]);
  const withNames = Buffer.concat([module, custom]);
  const stripped = stripWasmCustomSections(withNames);
  assert.deepEqual(stripped, module);
  assert.equal((await WebAssembly.instantiate(stripped)).instance.exports.f(), 42);
  assert.equal(WebAssembly.Module.customSections(new WebAssembly.Module(stripped), 'name').length, 0);
  assert.throws(() => stripWasmCustomSections(withNames.subarray(0, -1)));
});
