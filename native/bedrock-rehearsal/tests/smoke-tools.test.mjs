import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readLevelMetadata } from './level-metadata.mjs';

const tool = join(dirname(fileURLToPath(import.meta.url)), 'isolated-smoke.mjs');
const env = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith('DYNAMICX_REHEARSAL_TEST_')) delete env[key];
function invoke(args) { return spawnSync(process.execPath, [tool, ...args], { env, encoding: 'utf8', timeout: 10000 }); }
function int(value) { const out = Buffer.alloc(4); out.writeInt32LE(value); return out; }
function string(value) { const data = Buffer.from(value); const prefix = Buffer.alloc(2); prefix.writeUInt16LE(data.length); return Buffer.concat([prefix, data]); }
function tag(type, name, payload) { return Buffer.concat([Buffer.from([type]), string(name), payload]); }
function level(tags) {
  const payload = Buffer.concat([Buffer.from([10, 0, 0]), ...tags, Buffer.from([0])]);
  return Buffer.concat([int(10), int(payload.length), payload]);
}
const network = tag(3, 'NetworkVersion', int(2225));
const version = tag(9, 'lastOpenedWithVersion', Buffer.concat([Buffer.from([3]), int(5), ...[1, 26, 60, 6, 0].map(int)]));

test('help and omitted --run never create or spawn a runtime', () => {
  for (const [args, expected] of [[['--help'], 0], [[], 2], [['--runtime', 'unused'], 2]]) {
    const result = invoke(args);
    assert.equal(result.status, expected);
    assert(!result.stdout.includes('OWNED_ROOT=') && !result.stdout.includes('EVIDENCE='));
  }
});
test('invalid, repeated and incomplete options fail before runtime creation', () => {
  for (const args of [['--run', '--unknown'], ['--run', '--dll'], ['--run', '--run'], ['--run']]) {
    const result = invoke(args);
    assert.notEqual(result.status, 0);
    assert(!result.stdout.includes('OWNED_ROOT=') && !result.stdout.includes('EVIDENCE='));
  }
});
test('bounded NBT parser reads little-endian version evidence', () => {
  assert.deepEqual(readLevelMetadata(level([network, version])), {
    networkProtocolVersion: 2225, lastOpenedWithVersion: [1, 26, 60, 6, 0], minimumCompatibleClientVersion: undefined,
  });
});
test('bounded NBT parser rejects truncation, duplicate keys and oversized lists', () => {
  const data = level([network, version]);
  assert.throws(() => readLevelMetadata(data.subarray(0, data.length - 1)));
  assert.throws(() => readLevelMetadata(level([network, network, version])));
  const huge = tag(9, 'huge', Buffer.concat([Buffer.from([3]), int(0x7fffffff)]));
  assert.throws(() => readLevelMetadata(level([network, version, huge])));
  const negative = tag(9, 'negative', Buffer.concat([Buffer.from([3]), int(-1)]));
  assert.throws(() => readLevelMetadata(level([network, version, negative])));
});
