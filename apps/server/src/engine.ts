import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { isJava, type Project } from "./types.js";
import { exportJavaStructure, importJavaStructure } from "./java-structure.js";
import { javaNbtEdit } from "./java-edit.js";
import { Worker } from "node:worker_threads";
import { embedded, embeddedAsset } from "./runtime.js";
import { wasmWorkerSource } from "./wasm-worker.js";

export interface EngineResult {
  ok: boolean;
  result?: any;
  project?: Project;
  error?: string;
}
interface PendingCall {
  resolve: (x: EngineResult) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}
type EngineTransport =
  | { kind: "wasm"; worker: Worker }
  | { kind: "native"; child: ChildProcessWithoutNullStreams };
interface EngineInstance {
  transport: EngineTransport;
  pending: Map<string, PendingCall>;
  stopped: boolean;
}

export const MAX_ENGINE_REQUEST_BYTES = 128 * 1024 * 1024;
export const MAX_ENGINE_PROJECT_BYTES = MAX_ENGINE_REQUEST_BYTES - 1024;
const MAX_JSON_DEPTH = 120;

// Run the check in the serializer before descending, including arbitrary Tag.value
// objects. This rejects pathological NBT before either JS or serde can overflow.
function engineJson(value: unknown): string {
  const ancestors: object[] = [];
  return JSON.stringify(value, function (_key, item) {
    while (ancestors.length && ancestors.at(-1) !== this) ancestors.pop();
    if (item && typeof item === "object") {
      if (ancestors.length >= MAX_JSON_DEPTH)
        throw new Error(`Engine JSON exceeds depth limit (${MAX_JSON_DEPTH})`);
      if (ancestors.includes(item))
        throw new Error("Engine JSON must not contain cycles");
      ancestors.push(item);
    }
    return item;
  });
}

export function assertProjectFitsEngine(project: Project): void {
  // Include the request envelope's depth and reserve bytes for framing and small
  // arguments, so a committed project can still be validated on the next call.
  if (Buffer.byteLength(engineJson({ project })) > MAX_ENGINE_PROJECT_BYTES)
    throw new Error(
      "Project exceeds the 128 MiB engine request budget; split the project before committing"
    );
}

export class Engine {
  private instance?: EngineInstance;
  constructor(private root: string) {}
  private stop(instance: EngineInstance, error: Error) {
    if (instance.stopped) return;
    instance.stopped = true;
    // Detach before rejecting: the next promise continuation may immediately retry.
    // Late events can only reach this instance's requests, never a replacement's.
    if (this.instance === instance) this.instance = undefined;
    for (const task of instance.pending.values()) {
      clearTimeout(task.timer);
      task.reject(error);
    }
    instance.pending.clear();
    if (instance.transport.kind === "wasm")
      void instance.transport.worker.terminate();
    else instance.transport.child.kill();
  }
  private start(): EngineInstance {
    const wasmPath = process.env.DYNAMICX_ENGINE_WASM;
    let transport: EngineTransport;
    if (embedded || wasmPath) {
      const bytes = embedded
        ? embeddedAsset("engine.wasm")
        : readFileSync(wasmPath!);
      if (!bytes)
        throw new Error("Embedded Rust WebAssembly engine is missing");
      transport = {
        kind: "wasm",
        worker: new Worker(wasmWorkerSource, { eval: true, workerData: bytes }),
      };
    } else {
      const suffix = process.platform === "win32" ? ".exe" : "";
      const binary =
        process.env.DYNAMICX_ENGINE ||
        [
          join(this.root, "target/release/dynamicx-engine" + suffix),
          join(this.root, "target/debug/dynamicx-engine" + suffix),
        ].find(existsSync);
      if (!binary)
        throw new Error(
          "Rust engine not built; run npm run build:engine first"
        );
      transport = {
        kind: "native",
        child: spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"] }),
      };
    }
    const instance: EngineInstance = {
      transport,
      pending: new Map(),
      stopped: false,
    };
    this.instance = instance;
    const fail = (error: Error) => this.stop(instance, error);
    if (transport.kind === "wasm") {
      const { worker } = transport;
      worker.on(
        "message",
        (message: { id?: string; answer?: string; error?: string }) => {
          if (instance.stopped) return;
          try {
            if (
              !message ||
              typeof message.id !== "string" ||
              !instance.pending.has(message.id)
            )
              throw new Error(
                "Rust WebAssembly engine returned an uncorrelated response" +
                  (message?.error ? ": " + message.error : "")
              );
            if (message.error) throw new Error(message.error);
            const result = JSON.parse(message.answer!);
            if (!result || typeof result.ok !== "boolean")
              throw new Error(
                "Rust WebAssembly engine returned an invalid response"
              );
            const task = instance.pending.get(message.id)!;
            clearTimeout(task.timer);
            instance.pending.delete(message.id);
            task.resolve(result);
          } catch (e) {
            fail(e as Error);
          }
        }
      );
      worker.on("error", fail);
      worker.on("exit", (code) =>
        fail(new Error(`Rust WebAssembly engine exited (${code})`))
      );
      return instance;
    }
    const { child } = transport;
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdin.on("error", fail);
    child.stderr.on("data", (b) => process.stderr.write(b));
    child.stdout.on("data", (chunk: string) => {
      if (instance.stopped) return;
      buffer += chunk;
      if (Buffer.byteLength(buffer) > 192 * 1024 * 1024) {
        fail(new Error("Rust engine response limit exceeded"));
        return;
      }
      let at: number;
      while ((at = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        try {
          const answer = JSON.parse(line);
          if (!answer || typeof answer.ok !== "boolean")
            throw new Error("Rust engine returned an invalid response");
          const task =
            typeof answer.id === "string"
              ? instance.pending.get(answer.id)
              : undefined;
          // Syntax/size failures cannot always recover an id. Fail this instance
          // immediately instead of leaving every in-flight call waiting 120s.
          if (!task)
            throw new Error(
              "Rust engine returned an uncorrelated response" +
                (answer.error ? ": " + answer.error : "")
            );
          clearTimeout(task.timer);
          instance.pending.delete(answer.id);
          task.resolve(answer);
        } catch (e) {
          fail(e as Error);
          return;
        }
      }
    });
    child.on("error", fail);
    child.on("exit", (code) => fail(new Error(`Rust engine exited (${code})`)));
    return instance;
  }
  async call(
    op: string,
    project?: Project,
    args: Record<string, any> = {}
  ): Promise<EngineResult> {
    const id = randomUUID();
    const payload = engineJson({ id, op, project, args }) + "\n";
    if (Buffer.byteLength(payload) > MAX_ENGINE_REQUEST_BYTES)
      throw new Error("Engine request exceeds 128 MiB");
    if (project && isJava(project.version)) {
      if (op === "export_structure")
        return { ok: true, result: exportJavaStructure(project, args) };
      if (op === "import_structure") {
        const response = importJavaStructure(project, args);
        assertProjectFitsEngine(response.project);
        const validation = await this.call(
          "project_validate",
          response.project,
          {}
        );
        if (!validation.result.valid)
          throw new Error(
            "Imported Java structure failed validation: " +
              JSON.stringify(validation.result.issues)
          );
        return { ok: true, ...response };
      }
      if (["nbt_sign", "nbt_banner", "nbt_container"].includes(op))
        return this.call("block_set", project, {
          pos: args.pos,
          block: javaNbtEdit(project, op, args),
        });
      if (op === "export_level")
        throw new Error(
          "Java level.dat is generated by exportJavaWorld, not the Bedrock codec"
        );
    }
    const instance = this.instance ?? this.start();
    const answer = await new Promise<EngineResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (instance.pending.has(id))
          this.stop(instance, new Error("Engine operation timed out"));
      }, 120_000);
      instance.pending.set(id, { resolve, reject, timer });
      try {
        if (instance.transport.kind === "wasm")
          instance.transport.worker.postMessage({ id, payload });
        else
          instance.transport.child.stdin.write(payload, (e) => {
            if (e) this.stop(instance, e);
          });
      } catch (e) {
        this.stop(instance, e as Error);
      }
    });
    if (!answer.ok) throw new Error(answer.error || "Engine operation failed");
    if (answer.project) assertProjectFitsEngine(answer.project);
    return answer;
  }
  close() {
    if (this.instance)
      this.stop(this.instance, new Error("Rust engine closed"));
  }
}
