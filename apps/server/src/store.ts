import {
  mkdir,
  readFile,
  writeFile,
  rename,
  readdir,
  rm,
  open,
  stat,
} from "node:fs/promises";
import { join, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { targetInfo, type Project } from "./types.js";
import { assertProjectFitsEngine } from "./engine.js";

type History = { undo: string[]; redo: string[] };
interface Journal {
  version: 1;
  projectId: string;
  snapshot: string;
  history: History;
}

export class ProjectStore {
  private summaries = new Map<
    string,
    { stamp: string; value: ReturnType<ProjectStore["summary"]> }
  >();
  private locks = new Map<string, Promise<void>>();
  private summary(p: Project) {
    return {
      id: p.id,
      name: p.name,
      version: p.version,
      ...targetInfo(p.version),
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      blockCount: p.blocks.length,
      entityCount: p.entities.length,
    };
  }
  constructor(readonly data: string) {}
  async init() {
    for (const d of ["projects", "history", "exports", "checkpoints"])
      await mkdir(join(this.data, d), { recursive: true });
    for (const entry of await readdir(join(this.data, "history"), {
      withFileTypes: true,
    })) {
      if (entry.isDirectory() && /^[\da-f-]{36}$/.test(entry.name))
        await this.exclusive(entry.name, () => this.recover(entry.name));
    }
  }
  private checkId(id: string) {
    if (!/^[\da-f-]{36}$/.test(id)) throw new Error("Invalid project ID");
  }
  private path(id: string) {
    this.checkId(id);
    return join(this.data, "projects", id + ".json");
  }
  private historyPath(id: string) {
    this.checkId(id);
    return join(this.data, "history", id);
  }
  private async exclusive<T>(
    id: string,
    operation: () => Promise<T>
  ): Promise<T> {
    this.checkId(id);
    const previous = this.locks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => waiting);
    this.locks.set(id, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.locks.get(id) === tail) this.locks.delete(id);
    }
  }
  private async syncDirectory(path: string) {
    // Windows does not expose directory fsync. File data is still flushed before
    // rename; POSIX additionally persists the rename/unlink directory entries.
    if (process.platform === "win32") return;
    const file = await open(path, "r");
    try {
      await file.sync();
    } finally {
      await file.close();
    }
  }
  private async atomicWrite(path: string, contents: string | Uint8Array) {
    const temp = path + ".tmp-" + randomUUID();
    try {
      const file = await open(temp, "wx");
      try {
        await file.writeFile(contents);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temp, path);
      await this.syncDirectory(dirname(path));
    } finally {
      await rm(temp, { force: true }).catch(() => {});
    }
  }
  private async readProject(id: string): Promise<Project> {
    try {
      return JSON.parse(await readFile(this.path(id), "utf8"));
    } catch (e: any) {
      if (e.code === "ENOENT") throw new Error("Project not found");
      throw e;
    }
  }
  async list() {
    const files = (await readdir(join(this.data, "projects"))).filter((f) =>
        /^[\da-f-]{36}\.json$/.test(f)
      ),
      values = [];
    for (const file of files) {
      const id = file.slice(0, -5);
      values.push(
        await this.exclusive(id, async () => {
          await this.recover(id);
          const info = await stat(this.path(id)),
            stamp = info.mtimeMs + ":" + info.size;
          let cached = this.summaries.get(file);
          if (!cached || cached.stamp !== stamp) {
            cached = { stamp, value: this.summary(await this.readProject(id)) };
            this.summaries.set(file, cached);
          }
          return cached.value;
        })
      );
    }
    for (const key of this.summaries.keys())
      if (!files.includes(key)) this.summaries.delete(key);
    return values.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  async create(name: string, version: string) {
    const now = new Date().toISOString(),
      p: Project = {
        id: randomUUID(),
        name,
        version,
        createdAt: now,
        updatedAt: now,
        blocks: [],
        entities: [],
        metadata: {},
      };
    await this.save(p);
    return p;
  }
  async get(id: string): Promise<Project> {
    return this.exclusive(id, async () => {
      await this.recover(id);
      return this.readProject(id);
    });
  }
  private async saveProject(p: Project) {
    const previous = p.updatedAt;
    p.updatedAt = new Date(
      Math.max(Date.now(), (Date.parse(previous) || 0) + 1)
    ).toISOString();
    try {
      assertProjectFitsEngine(p);
      await this.atomicWrite(this.path(p.id), JSON.stringify(p));
    } catch (error) {
      p.updatedAt = previous;
      throw error;
    }
    this.summaries.delete(p.id + ".json");
  }
  async save(p: Project) {
    return this.exclusive(p.id, async () => {
      await this.recover(p.id);
      await this.saveProject(p);
    });
  }
  async remove(id: string) {
    return this.exclusive(id, async () => {
      await this.recover(id);
      await rm(this.path(id));
      await rm(this.historyPath(id), { recursive: true, force: true });
      this.summaries.delete(id + ".json");
    });
  }
  private validHistory(value: any): value is History {
    return (
      value &&
      ["undo", "redo"].every(
        (key) =>
          Array.isArray(value[key]) &&
          value[key].length <= 20 &&
          value[key].every(
            (name: unknown) =>
              typeof name === "string" && /^[\da-f-]{36}\.json\.gz$/.test(name)
          )
      )
    );
  }
  private async history(id: string): Promise<History> {
    try {
      const value = JSON.parse(
        await readFile(join(this.historyPath(id), "index.json"), "utf8")
      );
      if (!this.validHistory(value)) throw new Error("Invalid project history");
      return value;
    } catch (error: any) {
      if (error.code === "ENOENT") return { undo: [], redo: [] };
      throw error;
    }
  }
  private async index(id: string, h: History) {
    await this.atomicWrite(
      join(this.historyPath(id), "index.json"),
      JSON.stringify(h)
    );
  }
  private async snapshot(p: Project) {
    const dir = this.historyPath(p.id);
    await mkdir(dir, { recursive: true });
    const name = randomUUID() + ".json.gz";
    await this.atomicWrite(
      join(dir, name),
      gzipSync(JSON.stringify(p), { level: 1 })
    );
    return name;
  }
  private async recover(id: string) {
    const dir = this.historyPath(id),
      path = join(dir, "transaction.json");
    let journal: Journal;
    try {
      journal = JSON.parse(await readFile(path, "utf8"));
    } catch (error: any) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    if (
      journal.version !== 1 ||
      journal.projectId !== id ||
      !this.validHistory(journal.history) ||
      !this.validHistory({ undo: [journal.snapshot], redo: [] })
    )
      throw new Error("Invalid project transaction journal");
    const before: Project = JSON.parse(
      gunzipSync(await readFile(join(dir, journal.snapshot))).toString()
    );
    if (before.id !== id)
      throw new Error("Project transaction snapshot ID mismatch");
    // Repeating either write is safe. Keep the journal until BOTH files have
    // recovered; a failed rollback therefore fails closed and retries on restart.
    await this.atomicWrite(this.path(id), JSON.stringify(before));
    await this.index(id, journal.history);
    await rm(path);
    await this.syncDirectory(dir);
    this.summaries.delete(id + ".json");
  }
  private async transaction(
    before: Project,
    after: Project,
    old: History,
    next: History,
    snapshot: string,
    remove: string[]
  ) {
    const dir = this.historyPath(before.id),
      path = join(dir, "transaction.json"),
      updatedAt = after.updatedAt;
    const journal: Journal = {
      version: 1,
      projectId: before.id,
      snapshot,
      history: old,
    };
    await this.atomicWrite(path, JSON.stringify(journal));
    try {
      await this.saveProject(after);
      await this.index(before.id, next);
      // Removing the rollback journal is the commit point, not either rename.
      await rm(path);
    } catch (error) {
      after.updatedAt = updatedAt;
      try {
        await this.recover(before.id);
      } catch (recovery) {
        throw new AggregateError(
          [error, recovery],
          "Project transaction failed; recovery is required before access"
        );
      }
      throw error;
    }
    // Once unlinked, do not report failure and encourage a duplicate retry. File
    // data and both rename entries were already flushed before the commit point.
    await this.syncDirectory(dir).catch(() => {});
    await Promise.all(
      remove.map((name) => rm(join(dir, name), { force: true }).catch(() => {}))
    );
  }
  async commit(before: Project, after: Project) {
    return this.exclusive(before.id, async () => {
      if (before.id !== after.id)
        throw new Error("Project ID cannot change during an edit");
      await this.recover(before.id);
      assertProjectFitsEngine(after);
      const stored = await this.readProject(before.id);
      if (stored.updatedAt !== before.updatedAt)
        throw new Error("Project changed before commit");
      const old = await this.history(before.id),
        next: History = { undo: [...old.undo], redo: [] },
        snapshot = await this.snapshot(stored);
      next.undo.push(snapshot);
      const remove = [...old.redo];
      while (next.undo.length > 20) remove.push(next.undo.shift()!);
      await this.transaction(stored, after, old, next, snapshot, remove);
    });
  }
  async restore(current: Project, direction: "undo" | "redo") {
    return this.exclusive(current.id, async () => {
      await this.recover(current.id);
      const stored = await this.readProject(current.id);
      if (stored.updatedAt !== current.updatedAt)
        throw new Error("Project changed before restore");
      const old = await this.history(current.id),
        next: History = { undo: [...old.undo], redo: [...old.redo] },
        stack = next[direction],
        name = stack.at(-1);
      if (!name)
        throw new Error(
          direction === "undo" ? "No edit to undo" : "No edit to redo"
        );
      const restored: Project = JSON.parse(
        gunzipSync(
          await readFile(join(this.historyPath(current.id), name))
        ).toString()
      );
      if (restored.id !== current.id)
        throw new Error("Project history snapshot ID mismatch");
      assertProjectFitsEngine(restored);
      const snapshot = await this.snapshot(stored),
        reverse = direction === "undo" ? "redo" : "undo";
      next[reverse].push(snapshot);
      stack.pop();
      restored.updatedAt = stored.updatedAt;
      await this.transaction(stored, restored, old, next, snapshot, [name]);
      return restored;
    });
  }
  async checkpoint(p: Project, label: string) {
    const path = join(
      this.data,
      "checkpoints",
      p.id + "-" + Date.now() + ".json.gz"
    );
    await writeFile(
      path,
      gzipSync(
        JSON.stringify({ ...p, metadata: { ...p.metadata, checkpoint: label } })
      )
    );
    return { path, label };
  }
}
export function commandUsesEntities(command: string): boolean {
  return (
    /(?:^|\s)(?:summon|kill|tp|teleport|ride|event|replaceitem|damage|effect|give|clear|enchant|loot|spreadplayers|spawnpoint|xp|experience|gamemode|function|scriptevent)\b/i.test(
      command.replace(/^\//, "")
    ) ||
    /(?:^|\s)structure\s+load\b/i.test(command) ||
    /@[pares](?:\[|\b)/i.test(command) ||
    /execute\s+(?:as|at|positioned as|rotated as|facing entity)/i.test(command)
  );
}
export function requiresEntityPermission(value: unknown): boolean {
  const pending: { value: unknown; depth: number }[] = [{ value, depth: 0 }],
    seen = new WeakSet<object>();
  while (pending.length) {
    const { value, depth } = pending.pop()!;
    if (!value || typeof value !== "object") continue;
    if (depth >= 120) throw new Error("NBT/JSON exceeds depth limit (120)");
    if (seen.has(value)) continue;
    seen.add(value);
    for (const [k, v] of Object.entries(value as Record<string, any>)) {
      if (
        /^(SpawnData|SpawnPotentials|EntityTag|EntityData|EntityIdentifier|Occupants|Bees|mob_id)$/i.test(
          k
        )
      )
        return true;
      if (
        k === "Command" &&
        typeof v?.value === "string" &&
        commandUsesEntities(v.value)
      )
        return true;
      if (
        k === "name" &&
        typeof v === "string" &&
        /(spawn_egg|mob_spawner|bee_nest|beehive)$/.test(v)
      )
        return true;
      if (v && typeof v === "object")
        pending.push({ value: v, depth: depth + 1 });
    }
  }
  return false;
}
