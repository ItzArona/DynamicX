export type Vec3 = [number, number, number];
export type State = string | number | boolean;
export interface Tag { type: string; value: any }
export interface Block { pos: Vec3; name: string; states: Record<string, State>; nbt?: Record<string, Tag> }
export interface Entity { id: string; identifier: string; pos: Vec3; nbt?: Record<string, Tag> }
export interface Project {
  id: string; name: string; version: string; createdAt: string; updatedAt: string;
  blocks: Block[]; entities: Entity[]; metadata: Record<string, unknown>;
}
export interface BlockDefinition {
  name: string; faces: Partial<Record<'up'|'down'|'north'|'south'|'east'|'west', string>>;
  faceTints?: Partial<Record<'up'|'down'|'north'|'south'|'east'|'west', string>>;
  transparent?: boolean; source: string; geometry?: string; warning?: string;
  available?: boolean | null; version?: string;
  resourceVersion?: string | null; resourceMode?: 'exact' | 'shared' | 'missing';
}
export const VERSIONS = ['1.26.0.2', '1.20.12.01'] as const;
export const LATEST_VERSION = VERSIONS[0];
export const keyOf = (p: Vec3) => p.join(',');
export const blockKey = (b: Pick<Block, 'name'|'states'>) => b.name + '|' + JSON.stringify(Object.fromEntries(Object.entries(b.states || {}).sort(([a], [c]) => a.localeCompare(c))));
