import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const hash = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");

export async function officialRconFixture() {
  const explicit = process.env.DYNAMICX_RCON_OFFICIAL_JAR;
  const candidate = explicit ? resolve(explicit) : join(root, "MinecraftJava-Resources/1.21.1-server.jar");
  if (!existsSync(candidate) && !explicit) return undefined;
  const jar = await realpath(candidate);
  const javaHome = process.env.DYNAMICX_RCON_JAVA_HOME ?? process.env.JAVA_HOME;
  const executable = (name: string) => javaHome ? join(javaHome, "bin", name + (process.platform === "win32" ? ".exe" : "")) : name;
  const java = executable("java"), javac = executable("javac");
  const { stderr, stdout } = await execute(java, ["-version"], { timeout: 10000, windowsHide: true });
  const version = /version "(\d+)/.exec(stderr + stdout);
  if (!version || Number(version[1]) < 21) throw new Error("Original Minecraft 1.21.1 protocol regression requires Java 21 or newer");
  const originalHash = await hash(jar);
  const scratch = await mkdtemp(join(tmpdir(), "dynamicx-official-rcon-"));
  let child: ReturnType<typeof spawn> | undefined;
  let closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
  let output = "";
  let cleaned = false;
  const close = async () => {
    if (cleaned) return;
    cleaned = true;
    try {
      if (child && closed) {
        child.stdin?.end();
        const timer = setTimeout(() => child?.kill(), 5000);
        try {
          const result = await closed;
          if (result.code !== 0) throw new Error(`Original protocol helper did not stop cleanly: ${JSON.stringify(result)}\n${output}`);
        } finally { clearTimeout(timer); }
      }
    } finally {
      await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      if (await hash(jar) !== originalHash) throw new Error("Original Minecraft jar changed during protocol regression");
    }
  };
  try {
    await execute(javac, ["--release", "21", "-d", scratch, join(root, "tests/support/rcon/OfficialRconProbe.java")], { timeout: 30000, windowsHide: true });
    child = spawn(java, ["-cp", scratch, "review.OfficialRconProbe", jar, scratch], { cwd: scratch, windowsHide: true, stdio: "pipe" });
    closed = new Promise((resolve, reject) => {
      child!.once("error", reject);
      child!.once("close", (code, signal) => resolve({ code, signal }));
    });
    // Attach a rejection handler immediately; startup/close still propagate the error.
    void closed.catch(() => {});
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Original protocol helper startup deadline\n${output}`)), 30000);
      const record = (chunk: Buffer) => {
        output = (output + chunk.toString()).slice(-128 * 1024);
        const ready = /PROBE_READY port=(\d+) class=avj signers=\d+ jars=\d+/.exec(output);
        if (ready) { clearTimeout(timer); resolve(Number(ready[1])); }
      };
      child!.stdout!.on("data", record);
      child!.stderr!.on("data", record);
      closed!.then(result => { clearTimeout(timer); reject(new Error(`Original protocol helper exited before ready: ${JSON.stringify(result)}\n${output}`)); }, error => { clearTimeout(timer); reject(error); });
    });
    return { port, jarSha256: originalHash, javaVersion: (stderr + stdout).trim(), get output() { return output; }, close };
  } catch (error) {
    await close();
    throw error;
  }
}
