import { createCipheriv, createDecipheriv, createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';

export const PAYLOAD_MAGIC = Buffer.from('44585041434b3031', 'hex');
export const PAYLOAD_LIMITS = Object.freeze({ packed: 160 * 1024 * 1024, expanded: 256 * 1024 * 1024, files: 512 });
const HEADER_SIZE = 8 + 12 + 16 + 64;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function readArchive(archive, limit) {
  if (archive?.format !== 1 || !Array.isArray(archive.files) || archive.files.length > limit.files) throw new Error('Invalid payload archive');
  const files = new Map();
  for (const entry of archive.files) {
    if (!entry || typeof entry.name !== 'string' || !/^[a-zA-Z0-9_./-]+$/.test(entry.name)
      || entry.name.split('/').some(part => !part || part === '.' || part === '..')
      || files.has(entry.name) || /\.map$/i.test(entry.name)) throw new Error('Invalid payload asset name');
    if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > limit.expanded
      || typeof entry.data !== 'string' || entry.data.length !== Math.ceil(entry.size / 3) * 4
      || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw new Error('Invalid payload asset metadata');
    const bytes = Buffer.from(entry.data, 'base64');
    if (bytes.length !== entry.size || bytes.toString('base64') !== entry.data || digest(bytes) !== entry.sha256) throw new Error('Payload asset integrity check failed');
    files.set(entry.name, bytes);
  }
  return files;
}

export function sealPayload(files) {
  const archive = { format: 1, files: [...files].map(([name, bytes]) => ({ name, size: bytes.length, sha256: digest(bytes), data: bytes.toString('base64') })) };
  readArchive(archive, PAYLOAD_LIMITS);
  const plaintext = Buffer.from(JSON.stringify(archive));
  if (plaintext.length > PAYLOAD_LIMITS.expanded) throw new Error('Payload archive is too large');
  const compressed = brotliCompressSync(plaintext, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } });
  const key = randomBytes(32), nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(PAYLOAD_MAGIC);
  const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const prefix = Buffer.concat([PAYLOAD_MAGIC, nonce, cipher.getAuthTag()]);
  // This key authenticates one build's payload, not the publisher's identity.
  // Its private half never enters the loader, metadata, or a file on disk.
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const signature = sign(null, Buffer.concat([prefix, ciphertext]), privateKey);
  const payload = Buffer.concat([prefix, signature, ciphertext]);
  if (payload.length > PAYLOAD_LIMITS.packed) throw new Error('Packed payload is too large');
  return { payload, key, publicKey: publicKey.export({ format: 'der', type: 'spki' }), sha256: digest(payload) };
}

export function openPayload(payload, trust, limits = PAYLOAD_LIMITS) {
  const limit = Object.fromEntries(Object.entries(PAYLOAD_LIMITS).map(([name, maximum]) => {
    const value = limits[name] ?? maximum;
    if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) throw new Error('Invalid payload limits');
    return [name, value];
  }));
  if (!Buffer.isBuffer(payload) || payload.length < HEADER_SIZE || payload.length > limit.packed
    || !payload.subarray(0, 8).equals(PAYLOAD_MAGIC)) throw new Error('Invalid protected payload');
  if (digest(payload) !== trust.sha256) throw new Error('Payload integrity check failed');
  const ciphertext = payload.subarray(HEADER_SIZE);
  const publicKey = createPublicKey({ key: trust.publicKey, format: 'der', type: 'spki' });
  if (!verify(null, Buffer.concat([payload.subarray(0, 36), ciphertext]), publicKey, payload.subarray(36, HEADER_SIZE))) throw new Error('Payload signature check failed');
  const decipher = createDecipheriv('aes-256-gcm', trust.key, payload.subarray(8, 20));
  decipher.setAAD(PAYLOAD_MAGIC);
  decipher.setAuthTag(payload.subarray(20, 36));
  const compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  // Bounds also apply after authentication so a malformed build cannot exhaust memory.
  const plaintext = brotliDecompressSync(compressed, { maxOutputLength: limit.expanded });
  return readArchive(JSON.parse(plaintext.toString('utf8')), limit);
}
