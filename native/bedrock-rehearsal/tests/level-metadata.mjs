import assert from 'node:assert/strict';

// Bounded, uncompressed little-endian Bedrock NBT; returns only version evidence.
export function readLevelMetadata(data) {
  assert(Buffer.isBuffer(data) && data.length >= 11 && data.length < 1024 * 1024, 'level.dat size');
  assert.equal(data.readUInt32LE(4), data.length - 8, 'level.dat payload size');
  let offset = 8, remaining = 100000;
  function take(count) {
    assert(Number.isInteger(count) && count >= 0 && offset + count <= data.length, 'NBT bounds');
    const bytes = data.subarray(offset, offset + count); offset += count; return bytes;
  }
  const byte = () => take(1).readUInt8();
  const length = () => {
    const count = take(4).readInt32LE();
    assert(count >= 0 && count <= remaining, 'NBT collection limit');
    remaining -= count;
    return count;
  };
  const string = () => new TextDecoder('utf-8', { fatal: true }).decode(take(take(2).readUInt16LE()));
  function payload(type, depth = 0) {
    assert(depth < 64 && --remaining >= 0, 'NBT depth/item limit');
    switch (type) {
      case 1: return take(1).readInt8();
      case 2: return take(2).readInt16LE();
      case 3: return take(4).readInt32LE();
      case 4: return take(8).readBigInt64LE().toString();
      case 5: return take(4).readFloatLE();
      case 6: return take(8).readDoubleLE();
      case 7: return take(length());
      case 8: return string();
      case 9: {
        const element = byte(), count = length();
        return Array.from({ length: count }, () => payload(element, depth + 1));
      }
      case 10: {
        const object = Object.create(null);
        let child;
        while ((child = byte()) !== 0) {
          const name = string();
          assert(!Object.hasOwn(object, name), 'Duplicate NBT tag');
          object[name] = payload(child, depth + 1);
        }
        return object;
      }
      case 11: return Array.from({ length: length() }, () => take(4).readInt32LE());
      case 12: return Array.from({ length: length() }, () => take(8).readBigInt64LE().toString());
      default: throw new Error(`Unsupported NBT type ${type}`);
    }
  }
  assert.equal(byte(), 10, 'NBT compound root'); string();
  const level = payload(10);
  assert.equal(offset, data.length, 'Complete NBT payload consumption');
  assert(Number.isSafeInteger(level.NetworkVersion), 'Missing NetworkVersion');
  assert(Array.isArray(level.lastOpenedWithVersion), 'Missing lastOpenedWithVersion');
  return {
    networkProtocolVersion: level.NetworkVersion,
    lastOpenedWithVersion: level.lastOpenedWithVersion,
    minimumCompatibleClientVersion: level.MinimumCompatibleClientVersion,
  };
}
