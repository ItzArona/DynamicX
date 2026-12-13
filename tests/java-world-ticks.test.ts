import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { unzipSync } from 'fflate';
import { exportJavaWorld } from '../apps/server/src/java-world.js';
import { decodeJavaNbt, encodeJavaNbt } from '../apps/server/src/java-nbt.js';
import { exportJavaStructure, importJavaStructure } from '../apps/server/src/java-structure.js';
import { tag } from '../apps/server/src/world.js';
import type { Block, Project, Tag, Vec3 } from '../apps/server/src/types.js';

const project = (version = '1.21.1'): Project => ({ id: '31f37aa8-e693-4da1-8f98-955b8a0d7ce6', name: 'Initial command ticks', version, createdAt: '', updatedAt: '', metadata: {}, blocks: [], entities: [] });
function command(pos: Vec3, name = 'minecraft:repeating_command_block', auto = 1): Block {
  return { pos, name, states: { facing: 'east', conditional: 'false' }, nbt: {
    id: tag('string', 'minecraft:command_block'), Command: tag('string', 'setblock 5 4 0 minecraft:emerald_block'),
    auto: tag('byte', auto), TrackOutput: tag('byte', 1), powered: tag('byte', 0), conditionMet: tag('byte', 0),
    SuccessCount: tag('int', 0), UpdateLastExecution: tag('byte', 1),
  } };
}
function chunk(files: Record<string, Uint8Array>, x: number, z: number): Record<string, Tag> {
  const region = Buffer.from(files[`region/r.${Math.floor(x / 32)}.${Math.floor(z / 32)}.mca`]);
  const slot = (((x % 32) + 32) % 32 + ((z % 32) + 32) % 32 * 32) * 4;
  const sector = region.readUIntBE(slot, 3), at = sector * 4096, length = region.readInt32BE(at);
  assert.ok(sector >= 2);
  assert.equal(region[at + 4], 2, 'Anvil entry uses zlib NBT');
  const decoded = decodeJavaNbt(inflateSync(region.subarray(at + 5, at + 4 + length)));
  assert.equal(decoded.xPos.value, x); assert.equal(decoded.zPos.value, z);
  return decoded;
}
function expectedTick(block: Block) {
  return { i: tag('string', block.name), x: tag('int', block.pos[0]), y: tag('int', block.pos[1]), z: tag('int', block.pos[2]), t: tag('int', 1), p: tag('int', 0) };
}
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

for (const version of ['1.20.1', '1.21.1']) test(`Java ${version} seeds an automatic repeating command block's first relative scheduled tick without changing its NBT`, () => {
  const p = project(version), block = command([6, 4, 0]); p.blocks = [block];
  const before = structuredClone(p);
  const exported = exportJavaWorld(p, null, false, [0, 4, 0]);
  const files = unzipSync(exported.bytes), root = chunk(files, 0, 0);
  assert.equal(root.block_ticks.type, 'list');
  assert.equal(root.block_ticks.value.length, 1);
  assert.equal(root.block_ticks.value[0].type, 'compound');
  assert.deepEqual(plain(root.block_ticks.value[0].value), expectedTick(block));
  assert.deepEqual(plain(decodeJavaNbt(encodeJavaNbt({ block_ticks: root.block_ticks })).block_ticks), plain(root.block_ticks));
  const nbt = root.block_entities.value[0].value;
  for (const [key, value] of Object.entries(block.nbt!)) assert.deepEqual(plain(nbt[key]), value, `imported ${key} is unchanged`);
  assert.equal(nbt.LastExecution, undefined, 'export never simulates execution or fabricates success');
  assert.equal(nbt.SuccessCount.value, 0);
  assert.deepEqual(p, before, 'export does not mutate the source project');
  assert.equal(decodeJavaNbt(Buffer.from(files['level.dat'])).Data.value.Time.value, '0');
  assert.deepEqual(root.fluid_ticks.value, []);
  assert.ok(exported.notes.some(note => note.includes('initial scheduled tick')));
});

test('Java initial ticks leave unpowered impulse, chain, inactive repeating and unrelated blocks unscheduled', () => {
  const p = project();
  p.blocks = [command([0, 4, 0], 'minecraft:command_block', 0), command([1, 4, 0], 'minecraft:chain_command_block', 1), command([2, 4, 0], 'minecraft:repeating_command_block', 0), command([3, 4, 0], 'minecraft:stone', 1)];
  const files = unzipSync(exportJavaWorld(p, null, false, [0, 4, 0]).bytes);
  const root = chunk(files, 0, 0);
  assert.deepEqual(root.block_ticks.value, []);
  assert.equal(root.block_entities.value[0].value.auto.value, 0, 'physical redstone triggering still owns impulse behavior');
});

test('Java initial scheduled ticks stay in their owning chunks and use absolute coordinates across negative region boundaries', () => {
  const p = project();
  p.blocks = [command([-513, -64, -1]), command([-1, 319, -513]), command([512, 4, 512]), command([31, 4, 0])];
  const files = unzipSync(exportJavaWorld(p, null, false, [0, 4, 0]).bytes);
  for (const block of p.blocks) {
    const root = chunk(files, Math.floor(block.pos[0] / 16), Math.floor(block.pos[2] / 16));
    assert.deepEqual(plain(root.block_ticks.value), [tag('compound', expectedTick(block))]);
  }
  assert.deepEqual(chunk(files, 0, 0).block_ticks.value, [], 'empty spawn chunk has no command ticks');
});

test('Java structure round-trip preserves automatic repeating NBT and world export reconstructs only its startup tick', () => {
  const source = project(); source.blocks = [command([6, 4, 0])];
  const target = importJavaStructure(project(), { base64: exportJavaStructure(source, { includeAir: false }).base64, origin: [-17, 6, 32] }).project;
  assert.equal(target.blocks[0].nbt!.auto.value, 1);
  const before = structuredClone(target);
  const files = unzipSync(exportJavaWorld(target, null, false, [-17, 6, 32]).bytes);
  const root = chunk(files, -2, 2);
  assert.deepEqual(plain(root.block_ticks.value[0].value), expectedTick(target.blocks[0]));
  assert.equal(root.block_entities.value[0].value.Command.value, source.blocks[0].nbt!.Command.value);
  assert.deepEqual(target, before);
});

test('Java multiple active repeaters receive exactly one independent normal-priority next-tick seed each', () => {
  const p = project(); p.blocks = [command([0, 4, 0]), command([1, 4, 0]), command([2, 4, 0], 'minecraft:repeating_command_block', -1)];
  const root = chunk(unzipSync(exportJavaWorld(p, null, false, [0, 4, 0]).bytes), 0, 0);
  assert.deepEqual(plain(root.block_ticks.value), p.blocks.map(block => tag('compound', expectedTick(block))));
});
