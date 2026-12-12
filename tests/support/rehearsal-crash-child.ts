import { createHash } from "node:crypto";
import { basename, dirname } from "node:path";
import {
  RehearsalManager,
  createMockRunner,
  type RehearsalRunner,
} from "../../apps/server/src/rehearsal/index.js";
import { RehearsalStorage } from "../../apps/server/src/rehearsal/storage.js";
import { makeProject } from "./rehearsal-fixtures.js";
import { requestFor } from "./rehearsal-api.js";

const dataRoot = process.argv[2];
if (!dataRoot)
  throw new Error("The crash fixture requires its isolated dataRoot.");

if (process.argv[3] === "publish-input") {
  const storage = RehearsalStorage.prototype as unknown as {
    atomicWrite(path: string, content: string): Promise<void>;
  };
  const write = storage.atomicWrite;
  storage.atomicWrite = async function (path, content) {
    await write.call(this, path, content);
    if (basename(path) === "input.json") {
      process.stdout.write(
        JSON.stringify({
          runDirectory: dirname(path),
          inputSha256: createHash("sha256").update(content).digest("hex"),
        }) + "\n",
        () => process.exit(0)
      );
      // Stop exactly between real input persistence and task publication, without a kill.
      await new Promise<void>(() => {});
    }
  };
  const manager = await RehearsalManager.open({ dataRoot, runner: createMockRunner() });
  await manager.start(requestFor(makeProject(), 0));
} else {
  const runner: RehearsalRunner = {
    kind: "mock",
    async run(context) {
      await context.phase("loading");
      await context.phase("running");
      const queued = await manager.start(requestFor(makeProject(), 0));
      process.stdout.write(
        JSON.stringify({ active: context.runId, queued: queued.runId }) + "\n"
      );
      // Intentional child exit leaves genuine on-disk nonterminal tasks and a stale lock.
      // No existing user process is signalled, and the manager is deliberately not closed.
      process.exit(0);
    },
  };
  const manager = await RehearsalManager.open({ dataRoot, runner });
  await manager.start(requestFor(makeProject(), 0));
}
