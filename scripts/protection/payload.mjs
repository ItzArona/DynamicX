import { createHash } from 'node:crypto';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';

export const PAYLOAD_MAGIC = Buffer.from('44585041434b3032', 'hex');
export const PAYLOAD_FORMAT = 2;
export const PAYLOAD_LIMITS = Object.freeze({ packed: 160 * 1024 * 1024, expanded: 256 * 1024 * 1024, files: 512 });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function readArchive(archive, limit) {
  if (archive?.format !== PAYLOAD_FORMAT || !Array.isArray(archive.files) || archive.files.length > limit.files) throw new Error('Invalid payload archive');
  const files = new Map();
  let total = 0;
  for (const entry of archive.files) {
    if (!entry || typeof entry.name !== 'string' || !/^[a-zA-Z0-9_./-]+$/.test(entry.name)
      || entry.name.split('/').some(part => !part || part === '.' || part === '..')
      || files.has(entry.name) || /\.map$/i.test(entry.name)) throw new Error('Invalid payload asset name');
    if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > limit.expanded
      || typeof entry.data !== 'string' || entry.data.length !== Math.ceil(entry.size / 3) * 4
      || typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw new Error('Invalid payload asset metadata');
    total += entry.size;
    if (total > limit.expanded) throw new Error('Payload assets are too large');
    const bytes = Buffer.from(entry.data, 'base64');
    if (bytes.length !== entry.size || bytes.toString('base64') !== entry.data || digest(bytes) !== entry.sha256) throw new Error('Payload asset integrity check failed');
    files.set(entry.name, bytes);
  }
  return files;
}

export function packPayload(files) {
  const entries = [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const archive = { format: PAYLOAD_FORMAT, files: entries.map(([name, bytes]) => ({ name, size: bytes.length, sha256: digest(bytes), data: bytes.toString('base64') })) };
  readArchive(archive, PAYLOAD_LIMITS);
  const plaintext = Buffer.from(JSON.stringify(archive));
  if (plaintext.length > PAYLOAD_LIMITS.expanded) throw new Error('Payload archive is too large');
  const compressed = brotliCompressSync(plaintext, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } });
  const payload = Buffer.concat([PAYLOAD_MAGIC, compressed]);
  if (payload.length > PAYLOAD_LIMITS.packed) throw new Error('Packed payload is too large');
  return { payload, sha256: digest(payload) };
}

export function openPayload(payload, expected, limits = PAYLOAD_LIMITS) {
  const limit = Object.fromEntries(Object.entries(PAYLOAD_LIMITS).map(([name, maximum]) => {
    const value = limits[name] ?? maximum;
    if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) throw new Error('Invalid payload limits');
    return [name, value];
  }));
  if (!Buffer.isBuffer(payload) || payload.length <= PAYLOAD_MAGIC.length || payload.length > limit.packed
    || !payload.subarray(0, PAYLOAD_MAGIC.length).equals(PAYLOAD_MAGIC)) throw new Error('Invalid payload');
  // This detects corruption, not publisher identity; the archive is intentionally unencrypted.
  if (typeof expected?.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expected.sha256)
    || digest(payload) !== expected.sha256) throw new Error('Payload integrity check failed');
  const plaintext = brotliDecompressSync(payload.subarray(PAYLOAD_MAGIC.length), { maxOutputLength: limit.expanded });
  return readArchive(JSON.parse(plaintext.toString('utf8')), limit);
}

export function createPayloadAccessor(assets) {
  // Never expose the verified buffers themselves to application consumers.
  return Object.freeze({ get: name => assets.has(name) ? Buffer.from(assets.get(name)) : undefined });
}
