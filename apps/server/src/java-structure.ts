import { randomUUID } from 'node:crypto';
import { decodeJavaNbt, encodeJavaNbt } from './java-nbt.js';
import { blockKey, keyOf, targetInfo, type Block, type Project, type Tag, type Vec3 } from './types.js';
import { tag } from './world.js';

export const compound = (value: Record<string, Tag>) => tag('compound', value);
export const ints = (value: number[]) => tag('list', value.map(n => tag('int', n)));
export function javaPalette(block: Pick<Block, 'name' | 'states'>): Tag {
  const properties = Object.fromEntries(Object.entries(block.states || {}).map(([key, value]) => [key, tag('string', String(value))]));
  return compound({ Name: tag('string', block.name), ...(Object.keys(properties).length ? { Properties: compound(properties) } : {}) });
}
function vector(value: unknown, integer = true): Vec3 {
  if (!Array.isArray(value) || value.length !== 3 || value.some(n => typeof n !== 'number' || !Number.isFinite(n) || Math.abs(n) > 30_000_000 || (integer && !Number.isInteger(n)))) throw new Error('Expected three valid coordinates');
  return value as Vec3;
}
function field(object: Record<string, Tag>, key: string, type: string): any {
  if (object[key]?.type !== type) throw new Error(`Java structure requires ${key}: ${type}`); return object[key].value;
}
function listVector(object: Record<string, Tag>, key: string, type = 'int'): Vec3 {
  const list: Tag[] = field(object, key, 'list'); if (list.some(t => t.type !== type)) throw new Error(`Invalid ${key} element type`);
  return vector(list.map(t => t.value), type === 'int');
}
export function structureBounds(project: Project, args: Record<string, any>): { lo: Vec3; hi: Vec3; size: Vec3; volume: number } {
  let lo: Vec3 = [0, 0, 0], hi: Vec3 = [0, 0, 0];
  if ((args.from === undefined) !== (args.to === undefined)) throw new Error('from and to must both be provided');
  if (args.from !== undefined) { const a = vector(args.from), b = vector(args.to); lo = a.map((n, i) => Math.min(n, b[i])) as Vec3; hi = a.map((n, i) => Math.max(n, b[i])) as Vec3; }
  else if (project.blocks.length) {
    lo = [...project.blocks[0].pos]; hi = [...lo];
    for (const b of project.blocks) for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], b.pos[i]); hi[i] = Math.max(hi[i], b.pos[i]); }
  }
  const size = hi.map((n, i) => n - lo[i] + 1) as Vec3, volume = size.reduce((a, b) => a * b, 1);
  if (volume > 4_000_000) throw new Error('Structure exceeds 4,000,000 cells; select a smaller region');
  return { lo, hi, size, volume };
}
export function exportJavaStructure(project: Project, args: Record<string, any>) {
  const { lo, hi, size, volume } = structureBounds(project, args), palette: Tag[] = [], ids = new Map<string, number>(), blocks: Tag[] = [];
  if (args.includeAir !== false && volume > 1_000_000) throw new Error('Java structure exceeds 1000000 serialized cells; use includeAir=false or split the selection');
  const inside = (p: Vec3) => p.every((n, i) => n >= lo[i] && n < hi[i] + 1);
  const selected = new Map(project.blocks.filter(b => inside(b.pos)).map(b => [keyOf(b.pos), b]));
  const add = (b: Block) => {
    const key = blockKey(b); let state = ids.get(key);
    if (state === undefined) { state = palette.length; ids.set(key, state); palette.push(javaPalette(b)); }
    const pos = b.pos.map((n, i) => n - lo[i]);
    const nbt = b.nbt ? { ...b.nbt } : undefined;
    if (nbt) for (const key of ['x', 'y', 'z']) delete nbt[key];
    if (blocks.length >= 1_000_000) throw new Error('Java structure exceeds 1000000 serialized cells; use includeAir=false or split the selection');
    blocks.push(compound({ pos: ints(pos), state: tag('int', state), ...(nbt ? { nbt: compound(nbt) } : {}) }));
  };
  if (args.includeAir !== false) {
    for (let y = lo[1]; y <= hi[1]; y++) for (let z = lo[2]; z <= hi[2]; z++) for (let x = lo[0]; x <= hi[0]; x++) {
      const pos: Vec3 = [x, y, z]; add(selected.get(keyOf(pos)) || { pos, name: 'minecraft:air', states: {} });
    }
  } else for (const block of selected.values()) add(block);
  const entities = args.includeEntities ? project.entities.filter(e => inside(e.pos)).map(e => {
    const pos = e.pos.map((n, i) => n - lo[i]), nbt = { ...e.nbt, id: tag('string', e.identifier) };
    if (e.nbt?.Passengers || e.nbt?.Leash) throw new Error('Passenger trees and leash references cannot be relocated safely; edit them in the target game');
    delete (nbt as Record<string, Tag>).UUID; delete (nbt as Record<string, Tag>).Pos;
    return compound({ pos: tag('list', pos.map(n => tag('double', n))), blockPos: ints(pos.map(Math.floor)), nbt: compound(nbt) });
  }) : [];
  const bytes = encodeJavaNbt({ DataVersion: tag('int', targetInfo(project.version).dataVersion), size: ints(size), palette: tag('list', palette), blocks: tag('list', blocks), entities: tag('list', entities) });
  return { base64: bytes.toString('base64'), size, origin: lo, blockCount: selected.size, byteLength: bytes.length, format: 'java-nbt' };
}
export function importJavaStructure(project: Project, args: Record<string, any>) {
  if (typeof args.base64 !== 'string' || args.base64.length > 90_000_000 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(args.base64)) throw new Error('Invalid or oversized base64 structure');
  const root = decodeJavaNbt(Buffer.from(args.base64, 'base64'));
  if (root.palettes) throw new Error('Multi-palette Java structures are not supported; select a single palette first');
  const dataVersion = field(root, 'DataVersion', 'int');
  if (dataVersion !== targetInfo(project.version).dataVersion) throw new Error('Structure DataVersion differs from the project (newer or older); convert it in the target Minecraft version first. No DataFixer runs here.');
  const size = listVector(root, 'size'), origin = vector(args.origin || [0, 0, 0]);
  if (size.some(n => n < 1) || size.reduce((a, b) => a * b, 1) > 4_000_000) throw new Error('Invalid or oversized Java structure dimensions');
  vector(origin.map((n, i) => n + size[i] - 1));
  const palette = (field(root, 'palette', 'list') as Tag[]).map(t => {
    if (t.type !== 'compound') throw new Error('Invalid palette entry'); const name = field(t.value, 'Name', 'string');
    const props = t.value.Properties ? field(t.value, 'Properties', 'compound') : {};
    const states = Object.fromEntries(Object.entries(props as Record<string, Tag>).map(([key, value]) => { if (value.type !== 'string') throw new Error('Java Properties must be strings'); return [key, value.value]; }));
    return { name, states };
  });
  const map = new Map(project.blocks.map(b => [keyOf(b.pos), b])), seen = new Set<string>(); let count = 0;
  for (const t of field(root, 'blocks', 'list') as Tag[]) {
    if (t.type !== 'compound') throw new Error('Invalid structure block');
    const rel = listVector(t.value, 'pos'); if (rel.some((n, i) => n < 0 || n >= size[i])) throw new Error('Block outside structure bounds');
    const index = field(t.value, 'state', 'int'), entry = palette[index]; if (!entry) throw new Error('Palette index out of bounds');
    const pos = vector(rel.map((n, i) => n + origin[i])), key = keyOf(pos);
    if (seen.has(key)) throw new Error('Duplicate structure position'); seen.add(key);
    const nbt = t.value.nbt ? { ...field(t.value, 'nbt', 'compound') } : undefined;
    if (nbt) ['x', 'y', 'z'].forEach((key, i) => nbt[key] = tag('int', pos[i]));
    if (entry.name === 'minecraft:air') map.delete(key);
    else if (entry.name !== 'minecraft:structure_void') map.set(key, { pos, ...entry, ...(nbt ? { nbt } : {}) });
    count++;
  }
  const entities = [...project.entities]; let entityCount = 0;
  if (args.includeEntities) for (const t of field(root, 'entities', 'list') as Tag[]) {
    if (t.type !== 'compound') throw new Error('Invalid structure entity'); const rel = listVector(t.value, 'pos', 'double'), nbt = { ...field(t.value, 'nbt', 'compound') };
    if (nbt.Passengers || nbt.Leash) throw new Error('Passenger trees and leash references cannot be relocated safely; import them in the target game');
    const identifier = field(nbt, 'id', 'string'); delete nbt.Pos; delete nbt.UUID;
    entities.push({ id: randomUUID(), identifier, pos: vector(rel.map((n, i) => n + origin[i]), false), nbt }); entityCount++;
  }
  if (map.size > 1_000_000 || entities.length > 10000) throw new Error('Project block or entity limit exceeded');
  return { project: { ...project, blocks: [...map.values()], entities }, result: { importedBlocks: count, importedEntities: entityCount, size, sourceDataVersion: dataVersion } };
}
