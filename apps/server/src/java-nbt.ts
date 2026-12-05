import { gunzipSync, gzipSync } from 'node:zlib';
import type { Tag } from './types.js';

const TYPES = ['end', 'byte', 'short', 'int', 'long', 'float', 'double', 'byteArray', 'string', 'list', 'compound', 'intArray', 'longArray'];
const MAX_BYTES = 96 * 1024 * 1024, MAX_ITEMS = 8_000_000;

// Java DataInput/DataOutput use modified UTF-8 (UTF-16 code units, including NUL).
function utf(value: string): Buffer {
  const bytes: number[] = [];
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c > 0 && c < 128) bytes.push(c);
    else if (c < 2048) bytes.push(192 | (c >> 6), 128 | (c & 63));
    else bytes.push(224 | (c >> 12), 128 | ((c >> 6) & 63), 128 | (c & 63));
  }
  if (bytes.length > 65535) throw new Error('Java NBT string exceeds 65535 modified UTF-8 bytes');
  const prefix = Buffer.alloc(2); prefix.writeUInt16BE(bytes.length);
  return Buffer.concat([prefix, Buffer.from(bytes)]);
}
function decodeUtf(bytes: Buffer): string {
  let result = '';
  for (let i = 0; i < bytes.length;) {
    const a = bytes[i++];
    if (a > 0 && a < 128) { result += String.fromCharCode(a); continue; }
    const count = (a & 224) === 192 ? 1 : (a & 240) === 224 ? 2 : -1;
    if (count < 0 || i + count > bytes.length) throw new Error('Invalid modified UTF-8 in Java NBT');
    let c = a & (count === 1 ? 31 : 15);
    for (let j = 0; j < count; j++) { const b = bytes[i++]; if ((b & 192) !== 128) throw new Error('Invalid modified UTF-8 continuation'); c = (c << 6) | (b & 63); }
    if ((count === 1 && c < 128 && c !== 0) || (count === 2 && c < 2048)) throw new Error('Overlong modified UTF-8');
    result += String.fromCharCode(c);
  }
  return result;
}
function integer(value: any, min: bigint, max: bigint): bigint {
  if ((typeof value !== 'string' || !/^-?\d+$/.test(value)) && (typeof value !== 'number' || !Number.isSafeInteger(value))) throw new Error('NBT integer must be safe or a decimal string');
  const n = BigInt(value); if (n < min || n > max) throw new Error('NBT integer out of range'); return n;
}
export function encodeJavaNbt(root: Record<string, Tag>, compressed = true): Buffer {
  // Aggregate small tags into fixed pages instead of retaining millions of tiny Buffers.
  const chunks: Buffer[] = []; let page = Buffer.allocUnsafe(65536), used = 0, bytes = 0, budget = MAX_ITEMS;
  const push = (b: Buffer) => {
    bytes += b.length; if (bytes > MAX_BYTES) throw new Error('Java NBT exceeds 96 MiB');
    let at = 0;
    while (at < b.length) {
      if (used === page.length) { chunks.push(page); page = Buffer.allocUnsafe(65536); used = 0; }
      const count = Math.min(page.length - used, b.length - at); b.copy(page, used, at, at + count); at += count; used += count;
    }
  };
  const len = (n: number) => { if (!Number.isInteger(n) || n < 0 || (budget -= n) < 0) throw new Error('Java NBT collection limit'); const b = Buffer.alloc(4); b.writeInt32BE(n); push(b); };
  const write = (tag: Tag, depth: number) => {
    if (!tag || depth > 64) throw new Error('Invalid or excessively nested Java NBT');
    const v = tag.value;
    switch (tag.type) {
      case 'byte': { const b = Buffer.alloc(1); b.writeInt8(Number(integer(v, -128n, 127n))); push(b); break; }
      case 'short': { const b = Buffer.alloc(2); b.writeInt16BE(Number(integer(v, -32768n, 32767n))); push(b); break; }
      case 'int': { const b = Buffer.alloc(4); b.writeInt32BE(Number(integer(v, -2147483648n, 2147483647n))); push(b); break; }
      case 'long': { const b = Buffer.alloc(8); b.writeBigInt64BE(integer(v, -(1n << 63n), (1n << 63n) - 1n)); push(b); break; }
      case 'float': case 'double': {
        if (typeof v !== 'number' || !Number.isFinite(v) || (tag.type === 'float' && !Number.isFinite(Math.fround(v)))) throw new Error('Invalid NBT floating-point value');
        const b = Buffer.alloc(tag.type === 'float' ? 4 : 8); if (tag.type === 'float') b.writeFloatBE(v); else b.writeDoubleBE(v); push(b); break;
      }
      case 'string': if (typeof v !== 'string') throw new Error('NBT string required'); else push(utf(v)); break;
      case 'compound': {
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('NBT compound object required');
        for (const [key, child] of Object.entries(v as Record<string, Tag>)) {
          if (--budget < 0) throw new Error('Java NBT tag limit'); const id = TYPES.indexOf(child?.type);
          if (id < 1) throw new Error('Unknown NBT type'); push(Buffer.from([id])); push(utf(key)); write(child, depth + 1);
        }
        push(Buffer.from([0])); break;
      }
      case 'list': {
        if (!Array.isArray(v)) throw new Error('NBT list required');
        const id = v.length ? TYPES.indexOf(v[0]?.type) : 0; if (id < 0) throw new Error('Unknown list type');
        push(Buffer.from([id])); len(v.length);
        for (const child of v) { if (TYPES.indexOf(child?.type) !== id || id === 0) throw new Error('NBT lists must be homogeneous'); write(child, depth + 1); } break;
      }
      case 'byteArray': case 'intArray': case 'longArray': {
        if (!Array.isArray(v)) throw new Error('NBT array required'); len(v.length);
        const type = tag.type === 'byteArray' ? 'byte' : tag.type === 'intArray' ? 'int' : 'long';
        for (const value of v) write({ type, value }, depth + 1); break;
      }
      default: throw new Error('Unknown NBT type: ' + tag.type);
    }
  };
  push(Buffer.from([10, 0, 0])); write({ type: 'compound', value: root }, 0);
  if (used) chunks.push(page.subarray(0, used));
  const result = Buffer.concat(chunks); return compressed ? gzipSync(result) : result;
}
export function decodeJavaNbt(input: Buffer): Record<string, Tag> {
  if (input.length > MAX_BYTES) throw new Error('Java NBT exceeds 96 MiB');
  const data = input[0] === 31 && input[1] === 139 ? gunzipSync(input, { maxOutputLength: MAX_BYTES }) : input;
  let at = 0, budget = MAX_ITEMS;
  const take = (n: number) => { if (n < 0 || at + n > data.length) throw new Error('Truncated Java NBT'); const b = data.subarray(at, at + n); at += n; return b; };
  const string = () => decodeUtf(take(take(2).readUInt16BE()));
  const len = () => { const n = take(4).readInt32BE(); if (n < 0 || (budget -= n) < 0) throw new Error('Invalid Java NBT collection length'); return n; };
  const read = (id: number, depth: number): Tag => {
    if (depth > 64 || id < 1 || id > 12) throw new Error('Invalid Java NBT type or nesting');
    let value: any;
    switch (id) {
      case 1: value = take(1).readInt8(); break;
      case 2: value = take(2).readInt16BE(); break;
      case 3: value = take(4).readInt32BE(); break;
      case 4: value = take(8).readBigInt64BE().toString(); break;
      case 5: value = take(4).readFloatBE(); break;
      case 6: value = take(8).readDoubleBE(); break;
      case 8: value = string(); break;
      case 10: {
        value = Object.create(null);
        while (true) { const child = take(1)[0]; if (!child) break; if (--budget < 0) throw new Error('Java NBT tag limit'); const key = string(); if (Object.hasOwn(value, key)) throw new Error('Duplicate NBT key'); value[key] = read(child, depth + 1); } break;
      }
      case 9: { const child = take(1)[0], n = len(); if (child > 12 || (n && child === 0)) throw new Error('Invalid NBT list type'); value = []; for (let i = 0; i < n; i++) value.push(read(child, depth + 1)); break; }
      default: { const n = len(), child = id === 7 ? 1 : id === 11 ? 3 : 4; value = []; for (let i = 0; i < n; i++) value.push(read(child, depth + 1).value); }
    }
    if ((id === 5 || id === 6) && !Number.isFinite(value)) throw new Error('Nonfinite Java NBT');
    return { type: TYPES[id], value };
  };
  if (take(1)[0] !== 10) throw new Error('Java NBT root must be a compound'); string(); const root = read(10, 0).value;
  if (at !== data.length) throw new Error('Trailing Java NBT bytes'); return root;
}
