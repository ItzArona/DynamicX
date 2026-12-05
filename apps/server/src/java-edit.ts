import { keyOf, type Block, type Project, type Tag } from './types.js';
import { compound } from './java-structure.js';
import { tag } from './world.js';

const COLORS = ['white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray', 'light_gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black'];
const PATTERNS: Record<string, string> = { b: 'base', bl: 'square_bottom_left', br: 'square_bottom_right', tl: 'square_top_left', tr: 'square_top_right', bs: 'stripe_bottom', ts: 'stripe_top', ls: 'stripe_left', rs: 'stripe_right', cs: 'stripe_center', ms: 'stripe_middle', drs: 'stripe_downright', dls: 'stripe_downleft', ss: 'small_stripes', cr: 'cross', sc: 'straight_cross', bt: 'triangle_bottom', tt: 'triangle_top', bts: 'triangles_bottom', tts: 'triangles_top', ld: 'diagonal_left', rd: 'diagonal_up_right', lud: 'diagonal_up_left', rud: 'diagonal_right', mc: 'circle', mr: 'rhombus', vh: 'half_vertical', hh: 'half_horizontal', vhr: 'half_vertical_right', hhb: 'half_horizontal_bottom', bo: 'border', cbo: 'curly_border', gra: 'gradient', gru: 'gradient_up', bri: 'bricks', glb: 'globe', cre: 'creeper', sku: 'skull', flo: 'flower', moj: 'mojang', pig: 'piglin', flw: 'flow', gus: 'guster' };
export function javaNbtEdit(project: Project, op: string, args: Record<string, any>): Block {
  const source = project.blocks.find(b => keyOf(b.pos) === keyOf(args.pos));
  if (!source) throw new Error('No block at pos; place the block first');
  if (!source.name.startsWith('minecraft:')) throw new Error('Use nbt_set with the mod-specific block entity schema for custom blocks');
  const block = structuredClone(source), nbt: Record<string, Tag> = block.nbt || {}, short = block.name.slice(10), modern = project.version === '1.21.1';
  if (op === 'nbt_sign') {
    if (!/(?:_sign|_wall_sign|_hanging_sign)$/.test(short)) throw new Error('nbt_sign requires a Java sign block');
    nbt.id = tag('string', short.includes('hanging') ? 'minecraft:hanging_sign' : 'minecraft:sign');
    for (const [key, lines] of [['front_text', args.text], ['back_text', args.backText || []]] as [string, string[]][]) {
      if (lines.length > 4 || lines.some(s => Buffer.byteLength(s) > 1024)) throw new Error('At most four sign lines, each <=1024 UTF-8 bytes');
      nbt[key] = compound({ messages: tag('list', Array.from({ length: 4 }, (_, i) => tag('string', JSON.stringify({ text: lines[i] || '' })))), color: tag('string', 'black'), has_glowing_text: tag('byte', 0) });
    }
    nbt.is_waxed = tag('byte', 0);
  } else if (op === 'nbt_banner') {
    if (!/(?:_banner|_wall_banner)$/.test(short)) throw new Error('nbt_banner requires a Java banner block');
    block.name = 'minecraft:' + COLORS[args.base] + (short.endsWith('_wall_banner') ? '_wall_banner' : '_banner');
    nbt.id = tag('string', 'minecraft:banner');
    nbt[modern ? 'patterns' : 'Patterns'] = tag('list', args.patterns.map((p: any) => {
      const name = PATTERNS[p.pattern] || p.pattern.replace(/^minecraft:/, ''), code = Object.keys(PATTERNS).find(k => PATTERNS[k] === name);
      if (!code || (!modern && ['flow', 'guster'].includes(name))) throw new Error(`Unsupported banner pattern ${p.pattern} for Java ${project.version}`);
      return modern ? compound({ pattern: tag('string', 'minecraft:' + name), color: tag('string', COLORS[p.color]) }) : compound({ Pattern: tag('string', code), Color: tag('int', p.color) });
    }));
    delete nbt[modern ? 'Patterns' : 'patterns'];
  } else if (op === 'nbt_container') {
    const kind = short.endsWith('shulker_box') ? 'shulker_box' : short;
    const capacities: Record<string, number> = { chest: 27, trapped_chest: 27, barrel: 27, shulker_box: 27, hopper: 5, dispenser: 9, dropper: 9, furnace: 3, blast_furnace: 3, smoker: 3, brewing_stand: 5 };
    const capacity = capacities[kind]; if (!capacity) throw new Error('Unsupported Java container; use nbt_set for other block entities');
    const slots = new Set<number>(); nbt.id = tag('string', 'minecraft:' + kind);
    nbt.Items = tag('list', args.items.map((item: any) => {
      if (item.slot >= capacity || slots.has(item.slot)) throw new Error(`Duplicate slot or slot outside container capacity (${capacity})`); slots.add(item.slot);
      const value: Record<string, Tag> = { Slot: tag('byte', item.slot), id: tag('string', item.name), [modern ? 'count' : 'Count']: tag(modern ? 'int' : 'byte', item.count) };
      if (modern) {
        if (item.tag) throw new Error('Java 1.21.1 uses item components, not legacy tag; supply components or nbt_set');
        const components = { ...item.components }; if (item.damage) components['minecraft:damage'] = tag('int', item.damage);
        if (Object.keys(components).length) value.components = compound(components);
      } else {
        if (item.components) throw new Error('Java 1.20.1 uses item tag, not components');
        const data = { ...item.tag }; if (item.damage) data.Damage = tag('int', item.damage); if (Object.keys(data).length) value.tag = compound(data);
      }
      return compound(value);
    }));
    delete nbt.LootTable; delete nbt.LootTableSeed;
  } else throw new Error('Unknown Java NBT helper');
  ['x', 'y', 'z'].forEach((key, i) => nbt[key] = tag('int', block.pos[i])); block.nbt = nbt; return block;
}
export function javaCommandBlock(args: Record<string, any>): Omit<Block, 'pos'> {
  if (args.tickDelay !== 0) throw new Error('Java command blocks do not support tickDelay; use repeaters or scheduled functions');
  return { name: 'minecraft:' + (args.mode === 'repeat' ? 'repeating_' : args.mode === 'chain' ? 'chain_' : '') + 'command_block', states: { facing: ['down', 'up', 'north', 'south', 'west', 'east'][args.facing], conditional: String(args.conditional) }, nbt: { id: tag('string', 'minecraft:command_block'), Command: tag('string', args.command), CustomName: tag('string', '{"text":""}'), auto: tag('byte', Number(args.alwaysActive)), TrackOutput: tag('byte', 1), powered: tag('byte', 0), conditionMet: tag('byte', 0), SuccessCount: tag('int', 0), UpdateLastExecution: tag('byte', 1) } };
}
