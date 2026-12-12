import { randomBytes } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { unzipSync } from "fflate";
import { fileDigest } from "./config.js";
import { RuntimeIpc } from "./ipc.js";
import { StringDecoder } from "node:string_decoder";
import { disableBedrockUploads, redactRuntimeText } from "./privacy.js";
import { JavaRcon } from "./rcon.js";
import {
  checkAborted,
  runtimeError,
  type InstalledRuntime,
  type PreparedWorld,
  type RuntimeServerOptions,
} from "./types.js";

const markerName = ".dynamicx-rehearsal-owned.json";
const skipped = new Set([
  "worlds",
  "world",
  "logs",
  "crashdumps",
  "backups",
  ".git",
  markerName,
  ".dynamicx-runtime-owner.json",
]);
export async function availablePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}
async function copyDistribution(
  source: string,
  dest: string,
  signal: AbortSignal
): Promise<void> {
  const budget = { files: 0, bytes: 0 };
  async function copy(from: string, to: string, depth: number): Promise<void> {
    checkAborted(signal);
    if (depth > 40)
      throw runtimeError(
        "RUNTIME_COPY_LIMIT",
        "Installation nesting is too deep"
      );
    const info = await lstat(from);
    if (info.isSymbolicLink())
      throw runtimeError(
        "UNSAFE_RUNTIME_PATH",
        "Runtime distribution contains a symbolic link/reparse point"
      );
    if (info.isDirectory()) {
      await mkdir(to, { recursive: true });
      for (const entry of await readdir(from)) {
        if (depth === 0 && skipped.has(entry.toLowerCase())) continue;
        await copy(join(from, entry), join(to, entry), depth + 1);
      }
    } else if (info.isFile()) {
      budget.files++;
      budget.bytes += info.size;
      if (budget.files > 150000 || budget.bytes > 8 * 1024 ** 3)
        throw runtimeError(
          "RUNTIME_COPY_LIMIT",
          "Installation exceeds isolated-copy budget"
        );
      await copyFile(from, to);
    } else
      throw runtimeError(
        "UNSAFE_RUNTIME_PATH",
        "Runtime distribution contains a non-regular file"
      );
  }
  await copy(source, dest, 0);
}
async function extractWorld(
  root: string,
  world: PreparedWorld,
  signal: AbortSignal
): Promise<void> {
  let total = 0;
  const files = unzipSync(world.bytes, {
    filter(file) {
      total += file.originalSize;
      if (total > 512 * 1024 * 1024)
        throw runtimeError(
          "WORLD_SIZE_LIMIT",
          "Prepared world exceeds 512 MiB"
        );
      return true;
    },
  });
  if (Object.keys(files).length > 30000)
    throw runtimeError(
      "WORLD_SIZE_LIMIT",
      "Prepared world contains too many entries"
    );
  if (!files["level.dat"])
    throw runtimeError(
      "WORLD_INVALID",
      "Prepared world must contain level.dat"
    );
  await mkdir(root, { recursive: true });
  for (const [name, bytes] of Object.entries(files)) {
    checkAborted(signal);
    if (
      !name ||
      name.includes("\0") ||
      /[\\:]/.test(name) ||
      isAbsolute(name) ||
      name.split("/").some((p) => p === ".." || p === ".")
    )
      throw runtimeError(
        "UNSAFE_WORLD_PATH",
        "World archive contains an unsafe entry"
      );
    const target = resolve(root, name),
      rel = relative(root, target);
    if (!rel || rel.startsWith(".." + sep) || isAbsolute(rel))
      throw runtimeError(
        "UNSAFE_WORLD_PATH",
        "World archive escapes its owned directory"
      );
    if (name.endsWith("/")) {
      await mkdir(target, { recursive: true });
      continue;
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes, { flag: "wx" });
  }
}
export class RuntimeInstance {
  readonly sessionId = randomBytes(24).toString("hex");
  readonly token = randomBytes(32).toString("hex");
  readonly ipcPort: number;
  private child?: ChildProcessWithoutNullStreams;
  private exited?: Promise<void>;
  private exitCode: number | null = null;
  private exitSignal: string | null = null;
  private dead = false;
  private spawnError?: Error;
  private stdout = "";
  private logBytes = 0;
  private logStreams = new Map<
    string,
    { decoder: StringDecoder; line: string; dropping: boolean }
  >();
  private logTail: Promise<void> = Promise.resolve();
  private forced = false;
  private cleaned = false;
  ipc?: RuntimeIpc;
  rcon?: JavaRcon;
  handshake?: Record<string, any>;
  private constructor(
    readonly root: string,
    readonly installed: InstalledRuntime,
    port: number,
    private options: RuntimeServerOptions,
    private log: (text: string) => Promise<void>
  ) {
    this.ipcPort = port;
  }

  static async prepare(
    installed: InstalledRuntime,
    runId: string,
    world: PreparedWorld,
    options: RuntimeServerOptions,
    signal: AbortSignal,
    log: (text: string) => Promise<void>
  ): Promise<RuntimeInstance> {
    checkAborted(signal);
    const base = await realpath(options.temporaryRoot ?? tmpdir()),
      systemTemp = await realpath(tmpdir());
    const rel = relative(systemTemp, base);
    if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel))
      throw runtimeError(
        "UNSAFE_RUNTIME_PATH",
        "Runtime copies must be under the OS temporary directory"
      );
    const root = await realpath(
      await mkdtemp(join(base, "dynamicx-rehearsal-"))
    );
    const instance = new RuntimeInstance(
      root,
      installed,
      await availablePort(),
      options,
      log
    );
    await writeFile(
      join(root, markerName),
      JSON.stringify({
        schemaVersion: 1,
        sessionId: instance.sessionId,
        ownerPid: process.pid,
      }),
      { flag: "wx", mode: 0o600 }
    );
    try {
      await copyDistribution(installed.source, root, signal);
      for (const artifact of installed.artifacts) {
        checkAborted(signal);
        if ((await fileDigest(join(root, artifact.path))) !== artifact.sha256)
          throw runtimeError(
            "RUNTIME_CHANGED",
            `Copied runtime artifact changed: ${artifact.path}`
          );
      }
      if (
        !installed.commandRelative &&
        (await fileDigest(installed.command)) !==
          installed.profile.runtime.sha256
      )
        throw runtimeError(
          "RUNTIME_CHANGED",
          "External Java executable changed since discovery"
        );
      const java = installed.profile.kind === "java",
        worldRoot = java
          ? join(root, "world")
          : join(root, "worlds", "dynamicx");
      await extractWorld(worldRoot, world, signal);
      const gamePort = await availablePort(),
        secondaryPort = await availablePort();
      const common = [
        "server-name=DynamicX isolated rehearsal",
        "level-name=" + (java ? "world" : "dynamicx"),
        "server-ip=127.0.0.1",
        "server-port=" + gamePort,
        "online-mode=true",
        "enable-command-block=true",
        "command-block-enabled=true",
        "gamemode=creative",
        "difficulty=normal",
        "allow-cheats=true",
        "max-players=1",
        "view-distance=4",
        "simulation-distance=4",
      ];
      const extra = java
        ? [
            "enable-rcon=true",
            "rcon.port=" + instance.ipcPort,
            "rcon.password=" + instance.token,
            "broadcast-rcon-to-ops=false",
            "enable-query=false",
            "sync-chunk-writes=true",
            "white-list=true",
            "enforce-whitelist=true",
            "pause-when-empty-seconds=-1",
          ]
        : [
            "server-portv6=" + secondaryPort,
            "transport=nethernet",
            `server-udp-ports=127.0.0.1:${gamePort}:${gamePort}`,
            "allow-list=true",
            "enable-lan-visibility=false",
            "emit-server-telemetry=false",
            "tick-distance=4",
            "texturepack-required=false",
          ];
      await writeFile(
        join(root, "server.properties"),
        common.concat(extra).join("\n") + "\n"
      );
      await writeFile(
        join(root, java ? "whitelist.json" : "allowlist.json"),
        "[]\n"
      );
      if (java) await writeFile(join(root, "eula.txt"), "eula=true\n");
      else await disableBedrockUploads(root);
      await log(
        `Owned runtime prepared; run=${runId}; instance=${instance.sessionId}; source=${installed.source}; world archive installed before launch; no source world was copied.`
      );
      return instance;
    } catch (error) {
      await instance.stop().catch(() => undefined);
      throw error;
    }
  }
  private appendLog(stream: string, chunk: Buffer, final = false): void {
    if (this.logBytes >= 1024 * 1024) return;
    let state = this.logStreams.get(stream);
    if (!state) {
      state = { decoder: new StringDecoder("utf8"), line: "", dropping: false };
      this.logStreams.set(stream, state);
    }
    const text =
      state.decoder.write(chunk) + (final ? state.decoder.end() + "\n" : "");
    // Redact complete lines, not chunks: a credential may be split across stdout writes.
    for (const part of text.split(/(?<=\n)/)) {
      if (!state.dropping) state.line += part;
      if (state.line.length > 16384) {
        state.line = "";
        state.dropping = true;
      }
      if (!part.endsWith("\n")) continue;
      const safe = state.dropping
        ? "[oversize log line omitted]\n"
        : redactRuntimeText(state.line, this.token);
      state.line = "";
      state.dropping = false;
      this.logBytes += Buffer.byteLength(safe);
      if (this.logBytes > 1024 * 1024) break;
      this.logTail = this.logTail
        .then(() => this.log(`[${stream}] ${safe}`))
        .catch(() => undefined);
    }
  }
  assertAlive(): void {
    if (this.spawnError) throw this.spawnError;
    if (!this.child || this.dead)
      throw runtimeError(
        "RUNTIME_EXITED",
        `Owned server exited (code=${this.exitCode}, signal=${this.exitSignal})`
      );
  }
  async start(signal: AbortSignal): Promise<void> {
    checkAborted(signal);
    const profile = this.installed.profile;
    const command = this.installed.commandRelative
      ? join(this.root, this.installed.command)
      : this.installed.command;
    const env = {
      ...process.env,
      DYNAMICX_REHEARSAL_IPC_PORT: String(this.ipcPort),
      DYNAMICX_REHEARSAL_IPC_TOKEN: this.token,
      DYNAMICX_REHEARSAL_ENABLE_EXECUTION: "1",
      DYNAMICX_REHEARSAL_LOOPBACK_ONLY: "1",
      DYNAMICX_REHEARSAL_OWNED_ROOT: this.root,
      DYNAMICX_REHEARSAL_SESSION_ID: this.sessionId,
    };
    this.child = spawn(command, this.installed.args, {
      cwd: this.root,
      env,
      shell: false,
      windowsHide: true,
      stdio: "pipe",
    });
    this.child.stdin.on("error", () => undefined);
    this.child.stdout.on("data", (chunk: Buffer) => {
      this.stdout = (this.stdout + chunk.toString("utf8")).slice(-512 * 1024);
      this.appendLog("stdout", chunk);
    });
    this.child.stderr.on("data", (chunk: Buffer) =>
      this.appendLog("stderr", chunk)
    );
    this.exited = new Promise((resolve) => {
      this.child!.once("error", (error) => {
        this.spawnError = error;
      });
      this.child!.once("close", (code, signal) => {
        this.dead = true;
        this.exitCode = code;
        this.exitSignal = signal;
        resolve();
      });
    });
    const deadline = Date.now() + (this.options.startupTimeoutMs ?? 90000);
    let last: unknown,
      bootstrapped = false;
    while (Date.now() < deadline) {
      checkAborted(signal);
      this.assertAlive();
      try {
        if (profile.kind === "java") {
          const expected = new RegExp(
            `Starting minecraft server version ${profile.gameVersion.replace(
              /\./g,
              "\\."
            )}\\b`,
            "i"
          );
          if (!expected.test(this.stdout) || !/Done \(/.test(this.stdout))
            throw runtimeError(
              "RUNTIME_NOT_READY",
              "Awaiting actual Java startup version and world readiness"
            );
          this.rcon = await JavaRcon.connect(this.ipcPort, this.token, signal);
        } else {
          const expected = new RegExp(
            `Version:\\s*${profile.gameVersion.replace(/\./g, "\\.")}\\b`
          );
          if (
            !expected.test(this.stdout) ||
            !/Server started/i.test(this.stdout)
          )
            throw runtimeError(
              "RUNTIME_NOT_READY",
              "Awaiting actual BDS startup version and world readiness"
            );
          // The observer clones the real DedicatedServer command origin from this harmless console command.
          if (!bootstrapped) {
            this.child.stdin.write("list\n");
            bootstrapped = true;
          }
          const ipc = await RuntimeIpc.connect(this.ipcPort, signal);
          try {
            const hello = await ipc.request(
              "handshake",
              { token: this.token },
              signal
            );
            if (
              hello.protocolVersion !== 1 ||
              hello.bdsVersion !== profile.gameVersion ||
              hello.pluginName !== "DynamicXBedrockRehearsal" ||
              hello.sessionId !== this.sessionId ||
              hello.capabilities?.loopbackGuard !== true
            )
              throw runtimeError(
                "RUNTIME_IDENTITY_MISMATCH",
                "Owned runtime handshake identity or loopback guard does not match installed profile"
              );
            if (
              hello.capabilities?.executeCommand !== true ||
              hello.capabilities?.runScenario !== true
            )
              throw runtimeError(
                "RUNTIME_NOT_READY",
                "Awaiting actual command origin and execution capabilities"
              );
            this.handshake = hello;
            this.ipc = ipc;
          } catch (error) {
            ipc.close();
            throw error;
          }
        }
        await this.log(
          `Owned server ready; pid=${this.child!.pid}; version=${
            profile.gameVersion
          }; transport=${
            profile.kind === "java" ? "rcon" : "authenticated-native-ipc"
          }. Handshake is not execution completion.`
        );
        return;
      } catch (error) {
        last = error;
        if ((error as any).code === "RUNTIME_IDENTITY_MISMATCH") throw error;
      }
      await delay(100, undefined, { signal });
    }
    throw runtimeError(
      "RUNTIME_START_TIMEOUT",
      `Runtime did not become ready: ${
        (last as Error)?.message ?? "no bridge response"
      }`
    );
  }
  async stop(): Promise<Record<string, unknown>> {
    this.ipc?.close();
    this.rcon?.close();
    if (this.child && !this.dead) {
      if (!this.child.stdin.destroyed && this.child.stdin.writable)
        this.child.stdin.write("stop\n");
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        this.exited,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.options.stopTimeoutMs ?? 10000);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (!this.dead && this.child.pid && this.child.pid !== process.pid) {
        this.forced = true;
        this.child.kill("SIGKILL");
        await Promise.race([this.exited, delay(5000)]);
      }
      if (!this.dead)
        throw runtimeError(
          "RUNTIME_CLEANUP_FAILED",
          "Owned child has not exited; temporary world is preserved and the runtime queue is blocked"
        );
    }
    for (const stream of this.logStreams.keys())
      this.appendLog(stream, Buffer.alloc(0), true);
    await this.logTail;
    if (!this.cleaned) {
      const info = await lstat(this.root);
      const marker = JSON.parse(
        await readFile(join(this.root, markerName), "utf8")
      );
      if (
        !info.isDirectory() ||
        info.isSymbolicLink() ||
        (await realpath(this.root)) !== this.root ||
        marker.schemaVersion !== 1 ||
        marker.sessionId !== this.sessionId ||
        marker.ownerPid !== process.pid
      )
        throw runtimeError(
          "RUNTIME_OWNERSHIP_LOST",
          "Refusing cleanup because owned-directory identity changed"
        );
      await rm(this.root, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 100,
      });
      this.cleaned = true;
    }
    return {
      pid: this.child?.pid ?? null,
      exitCode: this.exitCode,
      exitSignal: this.exitSignal,
      forced: this.forced,
      cleaned: this.cleaned,
    };
  }
}
