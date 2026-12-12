import { createConnection, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { checkAborted, runtimeError } from "./types.js";

// One outstanding request per authenticated connection. A timed-out connection is never reused.
export class RuntimeIpc {
  private socket: Socket;
  private buffer = Buffer.alloc(0);
  private pending?: {
    id: string;
    responseBytes: number;
    resolve: (value: any) => void;
    reject: (error: Error) => void;
  };
  private failure?: Error;
  private constructor(port: number) {
    this.socket = createConnection({ host: "127.0.0.1", port });
    this.socket.on("data", (chunk) => this.receive(chunk));
    this.socket.on("error", (error) => this.fail(error));
    this.socket.on("close", () =>
      this.fail(runtimeError("IPC_CLOSED", "Runtime IPC connection closed"))
    );
  }
  static async connect(port: number, signal: AbortSignal): Promise<RuntimeIpc> {
    checkAborted(signal);
    const client = new RuntimeIpc(port);
    await new Promise<void>((resolve, reject) => {
      const abort = () =>
        done(runtimeError("RUN_CANCELLED", "IPC connection cancelled"));
      const timer = setTimeout(
        () => done(runtimeError("IPC_TIMEOUT", "IPC connect timed out")),
        1000
      );
      const done = (error?: Error) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        client.socket.removeListener("connect", ready);
        client.socket.removeListener("error", failed);
        if (error) {
          client.close();
          reject(error);
        } else resolve();
      };
      const ready = () => done(),
        failed = (error: Error) => done(error);
      client.socket.once("connect", ready);
      client.socket.once("error", failed);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
    return client;
  }
  private fail(error: Error): void {
    this.failure ??= error;
    this.pending?.reject(error);
    this.pending = undefined;
  }
  private receive(chunk: Buffer): void {
    if (this.failure) return;
    try {
      const pending = this.pending;
      if (!pending)
        throw runtimeError("IPC_PROTOCOL", "Unsolicited runtime response");
      pending.responseBytes += chunk.length;
      if (pending.responseBytes > 4 * 1024 * 1024)
        throw runtimeError(
          "IPC_FRAME_LIMIT",
          "Runtime response exceeds the per-request 4 MiB budget"
        );
      this.buffer = Buffer.concat([this.buffer, chunk]);
      const newline = this.buffer.indexOf(10);
      if (newline < 0) return;
      if (newline !== this.buffer.length - 1)
        throw runtimeError(
          "IPC_PROTOCOL",
          "A request must have exactly one response frame"
        );
      let value: any;
      try {
        value = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(
            this.buffer.subarray(0, newline)
          )
        );
      } catch {
        throw runtimeError(
          "IPC_PROTOCOL",
          "Runtime response must be valid UTF-8 JSON"
        );
      }
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        value.id !== pending.id ||
        typeof value.ok !== "boolean"
      )
        throw runtimeError(
          "IPC_PROTOCOL",
          "Uncorrelated or invalid runtime response"
        );
      const object = (item: unknown) =>
        !!item && typeof item === "object" && !Array.isArray(item);
      if (
        value.ok
          ? !object(value.result) || value.error !== undefined
          : !object(value.error) ||
            typeof value.error.code !== "string" ||
            typeof value.error.message !== "string" ||
            value.result !== undefined
      )
        throw runtimeError(
          "IPC_PROTOCOL",
          "Runtime response has an invalid result/error envelope"
        );
      this.buffer = Buffer.alloc(0);
      if (value.ok) pending.resolve(value.result);
      else pending.reject(runtimeError(value.error.code, value.error.message));
    } catch (error) {
      this.fail(error as Error);
      this.buffer = Buffer.alloc(0);
      this.socket.destroy();
    }
  }
  async request(
    op: string,
    fields: Record<string, unknown>,
    signal: AbortSignal,
    timeoutMs = 7000
  ): Promise<any> {
    checkAborted(signal);
    if (this.failure) throw this.failure;
    if (this.pending)
      throw runtimeError("IPC_BUSY", "Await the previous IPC operation");
    if (
      !/^[a-z_]+$/.test(op) ||
      !fields ||
      typeof fields !== "object" ||
      Array.isArray(fields) ||
      Object.hasOwn(fields, "id") ||
      Object.hasOwn(fields, "op")
    )
      throw runtimeError(
        "IPC_PROTOCOL",
        "Invalid operation or reserved request fields"
      );
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
      throw runtimeError(
        "IPC_PROTOCOL",
        "IPC deadline must be finite and positive"
      );
    const id = randomUUID(),
      frame = JSON.stringify({ ...fields, id, op }) + "\n";
    if (Buffer.byteLength(frame) > 64 * 1024)
      throw runtimeError("IPC_FRAME_LIMIT", "Runtime request exceeds 64 KiB");
    return new Promise((resolve, reject) => {
      const done = (error?: Error, value?: unknown) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        this.pending = undefined;
        if (error) reject(error);
        else resolve(value);
      };
      const abort = () => {
        done(runtimeError("RUN_CANCELLED", "Runtime request cancelled"));
        this.close();
      };
      const timer = setTimeout(() => {
        done(runtimeError("IPC_TIMEOUT", `${op} exceeded its deadline`));
        this.close();
      }, timeoutMs);
      this.pending = {
        id,
        responseBytes: 0,
        resolve: (value) => done(undefined, value),
        reject: (error) => done(error),
      };
      signal.addEventListener("abort", abort, { once: true });
      this.socket.write(frame, (error) => {
        if (error) {
          done(error);
          this.close();
        }
      });
      if (signal.aborted) abort();
    });
  }
  close(): void {
    this.socket.destroy();
    this.fail(runtimeError("IPC_CLOSED", "Runtime IPC closed"));
  }
}
