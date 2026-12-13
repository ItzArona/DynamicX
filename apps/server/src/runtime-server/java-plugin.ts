import { setTimeout as delay } from "node:timers/promises";
import type { JsonObject, RuntimeProfile } from "../rehearsal/types.js";
import type { JavaRcon } from "./rcon.js";
import { runtimeError } from "./types.js";

export const JAVA_OBSERVER = "DynamicXJavaRehearsal";
export const JAVA_OBSERVER_VERSION = "1.0.0";

type Position = { dimension: number; x: number; y: number; z: number };
type Transport = Pick<JavaRcon, "command">;

function invalid(message: string): never {
  throw runtimeError("RUNTIME_IDENTITY_MISMATCH", message);
}

// RCON is only the transport. Vanilla command output is never a plugin response.
export class JavaPlugin {
  private lastTick = -1;

  constructor(private transport: Transport, private sessionId: string) {}

  private async request(op: "hello" | "tick" | "block", signal: AbortSignal, args = "") {
    const output = (await this.transport.command(`dxrehearsal ${op}${args}`, signal)).trim();
    if (output.length > 180000 || !/^DX1:[A-Za-z0-9+/]+={0,2}$/.test(output))
      invalid(`Java rehearsal plugin did not answer ${op}; verify the installed mod and loader`);
    let data: JsonObject;
    try {
      const bytes = Buffer.from(output.slice(4), "base64");
      if (bytes.length > 128 * 1024 || bytes.toString("base64") !== output.slice(4)) throw new Error();
      data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      invalid("Malformed Java plugin response");
    }
    if (data?.op !== op || data.sessionId !== this.sessionId || typeof data.tick !== "number" ||
        !Number.isSafeInteger(data.tick) || data.tick < 0 || data.tick < this.lastTick)
      invalid("Uncorrelated Java plugin response or invalid game time");
    this.lastTick = data.tick;
    return data;
  }

  async hello(profile: RuntimeProfile, pid: number, signal: AbortSignal) {
    const hello = await this.request("hello", signal);
    const caps = hello.capabilities as JsonObject;
    if (hello.protocolVersion !== 1 || hello.processId !== pid ||
        hello.pluginName !== JAVA_OBSERVER || hello.pluginVersion !== JAVA_OBSERVER_VERSION ||
        hello.loader !== profile.loader?.name || hello.loaderVersion !== profile.loader?.version ||
        hello.gameVersion !== profile.gameVersion || caps?.blockObservation !== true ||
        caps.tickObservation !== true || caps.blockEntityNbt !== true || caps.stepping !== false)
      invalid("Java plugin identity or observation capabilities do not match the owned server");
    return hello;
  }

  async tick(signal: AbortSignal) {
    const data = await this.request("tick", signal);
    return { tick: this.lastTick, output: { op: data.op, tick: data.tick } };
  }

  async block(pos: Position, signal: AbortSignal): Promise<JsonObject> {
    const args = ` ${pos.x} ${pos.y} ${pos.z}`;
    // A forceload ticket is asynchronous. Never replace an unloaded block with air.
    const deadline = Date.now() + 10000;
    for (;;) {
      const data = await this.request("block", signal, args);
      if (data.dimension !== pos.dimension || data.x !== pos.x || data.y !== pos.y || data.z !== pos.z)
        invalid("Java plugin returned a different block position");
      if (data.errorCode === "CHUNK_UNLOADED" && Date.now() < deadline) {
        await delay(50, undefined, { signal });
        continue;
      }
      if (data.errorCode !== undefined || typeof data.typeName !== "string" ||
          !/^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(data.typeName) || !data.states ||
          typeof data.states !== "object" || Array.isArray(data.states) ||
          !Object.values(data.states).every(value => typeof value === "string") ||
          (data.nbt !== undefined && typeof data.nbt !== "string"))
        throw runtimeError("JAVA_BLOCK_OBSERVATION_FAILED", `Missing or invalid block at${args}`);
      return {
        ...pos, tick: data.tick, receivedAt: new Date().toISOString(), status: "observed",
        typeName: data.typeName, states: data.states,
        blockEntity: typeof data.nbt === "string"
          ? { nbtPresent: true, output: data.nbt } : { nbtPresent: false },
      };
    }
  }
}
