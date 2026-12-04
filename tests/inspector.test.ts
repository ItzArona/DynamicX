import assert from 'node:assert/strict';
import test from 'node:test';
import { hasBlockStates, hasMeaningfulNbt } from '../apps/web/src/inspector.js';

const tag = (type: string, value: unknown) => ({type, value});

test('empty block states are hidden; zero/false states remain visible', () => {
  assert.equal(hasBlockStates({}), false);
  assert.equal(hasBlockStates(undefined), false);
  assert.equal(hasBlockStates({facing_direction: 0}), true);
  assert.equal(hasBlockStates({powered_bit: false}), true);
});

test('metadata and recursively empty NBT do not create a data section', () => {
  const empty = [undefined, null, {}, {id: tag('string', 'Sign'), x: tag('int', 0), y: tag('int', 0), z: tag('int', 0)},
    {CustomName: tag('string', ' \n\t ')}, {Items: tag('list', [])}, {Items: tag('list', [tag('compound', {})])},
    {FrontText: tag('compound', {Text: tag('string', '\n\n'), Extra: tag('compound', {})}), BackText: tag('compound', {})},
    {RawEmpty: ['', ' ', {}, [], null]}, {ByteData: tag('byteArray', [])}, {IntData: tag('intArray', [])}, {LongData: tag('longArray', [])}];
  for (const value of empty) assert.equal(hasMeaningfulNbt(value), false, JSON.stringify(value));
});

test('meaningful NBT preserves zero, false, typed values, and nested identifiers', () => {
  const content = [{SuccessCount: tag('int', 0)}, {Locked: false}, {Locked: tag('byte', false)}, {Locked: tag('byte', 0)}, {CustomFlag: tag('compound', {enabled: false})},
    {LongValue: tag('long', '0')}, {ByteData: tag('byteArray', [0])}, {IntData: tag('intArray', [0])},
    {Items: tag('list', [tag('compound', {id: tag('string', 'minecraft:stone'), Count: tag('byte', 0)})])},
    {FrontText: tag('compound', {Text: tag('string', '入口\nWelcome')})}, {Coordinate: tag('compound', {x: tag('int', 0)})}];
  for (const value of content) assert.equal(hasMeaningfulNbt(value), true, JSON.stringify(value));
});

test('visibility checks never remove empty fields or change raw NBT types', () => {
  const nbt = {id: tag('string', 'Sign'), x: tag('int', 0), CustomName: tag('string', ''), FrontText: tag('compound', {Text: tag('string', '入口'), Ignore: tag('compound', {})}), Counter: tag('long', '0'), Enabled: false};
  const before = JSON.stringify(nbt);
  assert.equal(hasMeaningfulNbt(nbt), true);
  assert.equal(JSON.stringify(nbt), before);
  assert.equal(nbt.Counter.value, '0');
  assert.equal(nbt.CustomName.value, '');
});
