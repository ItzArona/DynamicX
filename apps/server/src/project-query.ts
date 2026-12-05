import type { Project, Vec3 } from './types.js';

export function projectStats(project: Project) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity], materials = new Map<string, number>();
  for (const block of project.blocks) {
    materials.set(block.name, (materials.get(block.name) || 0) + 1);
    block.pos.forEach((n, i) => { min[i] = Math.min(min[i], n); max[i] = Math.max(max[i], n); });
  }
  return { blockCount: project.blocks.length, entityCount: project.entities.length, bounds: project.blocks.length ? { min, max } : null, materials: [...materials].sort(([a], [b]) => a.localeCompare(b)).map(([name, count]) => ({ name, count })) };
}

export function queryBlocks(project: Project, args: { from?: Vec3; to?: Vec3; name?: string; offset: number; limit: number; includeNbt: boolean; expectedUpdatedAt?: string }) {
  if (!!args.from !== !!args.to) throw new Error('Supply both from and to, or neither');
  if (args.expectedUpdatedAt && args.expectedUpdatedAt !== project.updatedAt) throw new Error('Project changed; restart pagination with the new updatedAt revision');
  const low = args.from?.map((n, i) => Math.min(n, args.to![i])), high = args.to?.map((n, i) => Math.max(n, args.from![i]));
  const blocks = []; let total = 0;
  for (const block of project.blocks) {
    if (args.name && args.name !== block.name || low && block.pos.some((n, i) => n < low[i] || n > high![i])) continue;
    if (total >= args.offset && blocks.length < args.limit) blocks.push(args.includeNbt ? block : { pos: block.pos, name: block.name, states: block.states });
    total++;
  }
  return { projectId: project.id, updatedAt: project.updatedAt, total, offset: args.offset, limit: args.limit, nextOffset: args.offset + blocks.length < total ? args.offset + blocks.length : null, blocks };
}

// Shared by local MCP and HTTP relay: do not move multi-megabyte snapshots just to discard them.
export function compactResponse(name: string, response: any) {
  if (!response.project || name === 'project_open') return response;
  const p = response.project;
  return { ...response, result: name === 'project_create' ? undefined : response.result, project: { id: p.id, name: p.name, version: p.version, updatedAt: p.updatedAt, blockCount: p.blocks.length, entityCount: p.entities.length } };
}
