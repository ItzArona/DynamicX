import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ProtocolEvent, RehearsalLimits, RunSummary } from "./types.js";
import { RehearsalError, RUN_ID_PATTERN, validateRunId } from "./validation.js";

export class RehearsalStorage {
  readonly runsRoot: string;
  private readonly token = randomUUID();
  private locked = false;
  private readonly fileQueues = new Map<string, Promise<void>>();

  private constructor(readonly root: string, private limits: RehearsalLimits) {
    this.runsRoot = join(root, "rehearsals");
  }

  static async open(
    dataRoot: string,
    limits: RehearsalLimits
  ): Promise<RehearsalStorage> {
    if (
      typeof dataRoot !== "string" ||
      !dataRoot.trim() ||
      dataRoot.includes("\0")
    )
      throw new RehearsalError(
        "invalid_root",
        "dataRoot must be a non-empty path"
      );
    await mkdir(resolve(dataRoot), { recursive: true });
    const storage = new RehearsalStorage(
      await realpath(resolve(dataRoot)),
      limits
    );
    await mkdir(storage.runsRoot, { recursive: true });
    await storage.checkDirectory(storage.runsRoot);
    await storage.acquireLock();
    return storage;
  }

  private async checkDirectory(path: string): Promise<void> {
    const info = await lstat(path);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      (await realpath(path)) !== path
    )
      throw new RehearsalError(
        "unsafe_path",
        "Rehearsal path must be a real directory under dataRoot"
      );
  }

  private async checkRun(runId: string): Promise<void> {
    await this.checkDirectory(this.runsRoot);
    await this.checkDirectory(this.runDir(runId));
  }

  private async fileOperation<T>(
    path: string,
    action: () => Promise<T>
  ): Promise<T> {
    const result = (this.fileQueues.get(path) ?? Promise.resolve()).then(
      action
    );
    const tail = result.then(
      () => undefined,
      () => undefined
    );
    this.fileQueues.set(path, tail);
    try {
      return await result;
    } finally {
      if (this.fileQueues.get(path) === tail) this.fileQueues.delete(path);
    }
  }

  private async readBounded(path: string, limit: number): Promise<string> {
    // Keep stat/open/read/close on one snapshot, and release Windows readers before replacement.
    return this.fileOperation(path, async () => {
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > limit)
        throw new RehearsalError(
          "storage",
          "Rehearsal file is not a bounded regular file"
        );
      const file = await open(path, "r");
      try {
        const buffer = Buffer.alloc(Math.min(info.size, limit) + 1);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        if (bytesRead > limit)
          throw new RehearsalError(
            "storage",
            "Rehearsal file exceeds its size limit"
          );
        return buffer.subarray(0, bytesRead).toString("utf8");
      } finally {
        await file.close();
      }
    });
  }

  private async acquireLock(): Promise<void> {
    const path = join(this.runsRoot, ".manager.lock");
    const payload = JSON.stringify({ pid: process.pid, token: this.token });
    const create = async () => {
      const file = await open(path, "wx", 0o600);
      try {
        await file.writeFile(payload);
        await file.sync();
      } finally {
        await file.close();
      }
      this.locked = true;
    };
    try {
      await create();
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const recoveryPath = join(this.runsRoot, ".manager.recovery");
    let recovery;
    try {
      recovery = await open(recoveryPath, "wx", 0o600);
    } catch {
      throw new RehearsalError(
        "root_locked",
        "Rehearsal dataRoot is locked or lock recovery is in progress"
      );
    }
    try {
      const text = await this.readBounded(path, 1024);
      let owner: { pid?: number; token?: string };
      try {
        owner = JSON.parse(text);
      } catch {
        throw new RehearsalError(
          "root_locked",
          "Invalid manager lock; inspect it before removal"
        );
      }
      if (
        !Number.isSafeInteger(owner.pid) ||
        (owner.pid as number) < 1 ||
        typeof owner.token !== "string"
      )
        throw new RehearsalError("root_locked", "Invalid manager lock owner");
      try {
        process.kill(owner.pid as number, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") {
          if ((await this.readBounded(path, 1024)) !== text)
            throw new RehearsalError(
              "root_locked",
              "Manager lock owner changed"
            );
          await rm(path);
          try {
            await create();
            return;
          } catch {
            throw new RehearsalError(
              "root_locked",
              "Another rehearsal manager acquired this dataRoot"
            );
          }
        }
      }
      throw new RehearsalError(
        "root_locked",
        `Another rehearsal manager owns this dataRoot (pid ${owner.pid})`
      );
    } finally {
      await recovery.close();
      await rm(recoveryPath, { force: true });
    }
  }

  runDir(runId: string): string {
    validateRunId(runId);
    return join(this.runsRoot, runId);
  }
  taskPath(runId: string): string {
    return join(this.runDir(runId), "task.json");
  }
  inputPath(runId: string): string {
    return join(this.runDir(runId), "input.json");
  }
  recordsDir(runId: string): string {
    return join(this.runDir(runId), "records");
  }
  logsPath(runId: string): string {
    return join(this.runDir(runId), "diagnostics.ndjson");
  }

  async createRun(summary: RunSummary, input: unknown): Promise<void> {
    await this.checkDirectory(this.runsRoot);
    const dir = this.runDir(summary.runId);
    const stagingDir = join(
      this.runsRoot,
      `.dynamicx-rehearsal-staging-${summary.runId}-${randomUUID()}`
    );
    await mkdir(stagingDir, { recursive: false });
    try {
      const existing = await lstat(dir).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return undefined;
      });
      if (existing)
        throw new RehearsalError("storage", "Rehearsal run already exists");
      await mkdir(join(stagingDir, "records"));
      await this.atomicWrite(
        join(stagingDir, "input.json"),
        JSON.stringify(input)
      );
      await this.atomicWrite(
        join(stagingDir, "task.json"),
        JSON.stringify(summary)
      );
      // Publish only after every required run file exists; a crash leaves an ignored staging dir.
      await rename(stagingDir, dir);
    } catch (error) {
      await rm(stagingDir, { recursive: true, force: true }).catch(
        () => undefined
      );
      throw error;
    }
  }

  private async atomicWrite(path: string, content: string): Promise<void> {
    return this.fileOperation(path, async () => {
      const temporary = `${path}.tmp-${randomUUID()}`;
      try {
        await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
        for (let attempt = 0; ; attempt++) {
          try {
            await rename(temporary, path);
            break;
          } catch (error) {
            // External Windows readers/scanners can briefly deny replacement. Never unlink old data.
            if (
              process.platform !== "win32" ||
              attempt >= 5 ||
              !["EPERM", "EACCES", "EBUSY"].includes(
                (error as NodeJS.ErrnoException).code ?? ""
              )
            )
              throw error;
            await delay(10 * 2 ** attempt);
          }
        }
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => undefined);
        throw error;
      }
    });
  }

  async writeTask(summary: RunSummary): Promise<void> {
    await this.checkRun(summary.runId);
    await this.atomicWrite(
      this.taskPath(summary.runId),
      JSON.stringify(summary)
    );
  }

  async writeEvent(event: ProtocolEvent): Promise<void> {
    await this.checkRun(event.runId);
    const dir = this.recordsDir(event.runId);
    await this.checkDirectory(dir);
    const path = join(dir, `${String(event.sequence).padStart(12, "0")}.json`);
    const existing = await lstat(path).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return undefined;
    });
    if (existing)
      throw new RehearsalError("storage", "Event segment already exists");
    await this.atomicWrite(path, JSON.stringify(event));
  }

  async writeLogs(runId: string, content: string): Promise<void> {
    await this.checkRun(runId);
    await this.atomicWrite(this.logsPath(runId), content);
  }

  async listRunIds(): Promise<string[]> {
    await this.checkDirectory(this.runsRoot);
    const entries = await readdir(this.runsRoot, { withFileTypes: true });
    for (const entry of entries)
      if (entry.name.startsWith(".dynamicx-rehearsal-staging-"))
        process.emitWarning(
          `Ignoring unpublished rehearsal staging entry ${entry.name}`,
          { code: "DYNAMICX_REHEARSAL_UNPUBLISHED_RUN" }
        );
    const candidates = entries.filter((entry) =>
      RUN_ID_PATTERN.test(entry.name)
    );
    if (
      candidates.some((entry) => !entry.isDirectory() || entry.isSymbolicLink())
    )
      throw new RehearsalError(
        "unsafe_path",
        "Run path is not a real directory"
      );
    const runs: string[] = [];
    for (const entry of candidates) {
      let task;
      try {
        task = await lstat(this.taskPath(entry.name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        process.emitWarning(
          `Ignoring rehearsal directory without a published task: ${entry.name}`,
          { code: "DYNAMICX_REHEARSAL_UNPUBLISHED_RUN" }
        );
        continue;
      }
      if (!task.isFile() || task.isSymbolicLink())
        throw new RehearsalError(
          "unsafe_path",
          "Run task is not a regular file"
        );
      runs.push(entry.name);
    }
    if (runs.length > this.limits.maxRuns)
      throw new RehearsalError(
        "run_limit",
        "Existing rehearsal run count exceeds configured maxRuns"
      );
    return runs.sort();
  }

  async readTask(runId: string): Promise<RunSummary> {
    try {
      await this.checkRun(runId);
      return JSON.parse(
        await this.readBounded(this.taskPath(runId), 64 * 1024)
      ) as RunSummary;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw new RehearsalError(
          "not_found",
          `Rehearsal run not found: ${runId}`
        );
      throw error;
    }
  }

  async readInput(runId: string): Promise<unknown> {
    await this.checkRun(runId);
    return JSON.parse(
      await this.readBounded(this.inputPath(runId), this.limits.maxInputBytes)
    );
  }

  async readEventFiles(
    runId: string,
    afterSequence: number
  ): Promise<string[]> {
    await this.checkRun(runId);
    const dir = this.recordsDir(runId);
    await this.checkDirectory(dir);
    const entries = await readdir(dir);
    const files = entries.filter((name) => /^\d{12}\.json$/.test(name));
    if (files.length > this.limits.maxEvents)
      throw new RehearsalError(
        "storage",
        "Event segment count exceeds its limit"
      );
    return files
      .filter((name) => Number(name.slice(0, 12)) > afterSequence)
      .sort();
  }

  async readEvent(runId: string, file: string): Promise<ProtocolEvent> {
    if (!/^\d{12}\.json$/.test(file))
      throw new RehearsalError("storage", "Invalid record segment name");
    await this.checkRun(runId);
    await this.checkDirectory(this.recordsDir(runId));
    return JSON.parse(
      await this.readBounded(
        join(this.recordsDir(runId), file),
        this.limits.maxEventBytes
      )
    ) as ProtocolEvent;
  }

  async readLogs(runId: string): Promise<string> {
    await this.checkRun(runId);
    try {
      return await this.readBounded(
        this.logsPath(runId),
        this.limits.maxLogBytes
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  }

  async releaseLock(): Promise<void> {
    if (!this.locked) return;
    const path = join(this.runsRoot, ".manager.lock");
    const owner = JSON.parse(await this.readBounded(path, 1024)) as {
      token?: string;
    };
    if (owner.token === this.token) await rm(path, { force: true });
    this.locked = false;
  }
}
