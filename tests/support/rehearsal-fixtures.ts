import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Project } from '../../apps/server/src/types.js';

const fixtureRoot = fileURLToPath(new URL('../../target/rehearsal-fixtures/', import.meta.url));

export function makeProject(version = '1.26.0.2'): Project {
  return {
    id: 'qa-project',
    name: 'Independent rehearsal fixture',
    version,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:01.000Z',
    blocks: [{
      pos: [0, 64, 0],
      name: 'minecraft:chest',
      states: { facing_direction: 2 },
      nbt: {
        CustomName: { type: 'string', value: 'Original chest' },
        TickCount: { type: 'long', value: '9223372036854775806' },
        Items: { type: 'list', value: { type: 'compound', value: [] } },
      },
    }],
    entities: [{ id: 'qa-pig', identifier: 'minecraft:pig', pos: [1, 65, 1] }],
    metadata: { owner: { label: 'Original owner' }, nested: { values: [1, 2, 3] } },
  };
}

export async function snapshotDirectory(root: string): Promise<Record<string, string>> {
  const snapshot: Record<string, string> = {};
  async function visit(directory: string, prefix: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const relative = prefix + entry.name;
      if (entry.isDirectory()) await visit(join(directory, entry.name), relative + '/');
      else {
        assert(entry.isFile(), 'The fixture must not contain links to external files.');
        const bytes = await readFile(join(directory, entry.name));
        snapshot[relative] = bytes.length + ':' + createHash('sha256').update(bytes).digest('hex');
      }
    }
  }
  await visit(root, '');
  return snapshot;
}

export async function createRehearsalFixture(version?: string) {
  await mkdir(fixtureRoot, { recursive: true });
  const root = await mkdtemp(join(fixtureRoot, 'case-'));
  const originalRoot = join(root, 'original');
  const dataRoot = join(root, 'data');
  await mkdir(join(originalRoot, 'world', 'db'), { recursive: true });
  await mkdir(dataRoot);
  const project = makeProject(version);
  await writeFile(join(originalRoot, 'project.json'), JSON.stringify(project) + '\n');
  await writeFile(join(originalRoot, 'history.json'), JSON.stringify([{ revision: project.updatedAt, project }]) + '\n');
  await writeFile(join(originalRoot, 'world', 'level.dat'), Buffer.from('Original world sentinel\0\xff', 'latin1'));
  await writeFile(join(originalRoot, 'world', 'db', 'CURRENT'), 'MANIFEST-original\n');
  const before = await snapshotDirectory(originalRoot);
  return {
    root,
    dataRoot,
    originalRoot,
    project,
    async assertOriginalUnchanged() {
      assert.deepEqual(await snapshotDirectory(originalRoot), before, 'Rehearsal must not alter original project, history or world bytes.');
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

export function gate<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

export async function within<T>(promise: Promise<T>, label: string, timeoutMs = 5_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Timed out waiting for ' + label)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function eventually<T>(read: () => Promise<T>, accept: (value: T) => boolean, label: string, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T;
  do {
    last = await read();
    if (accept(last)) return last;
    await delay(10);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for ' + label + '; last value: ' + JSON.stringify(last));
}
