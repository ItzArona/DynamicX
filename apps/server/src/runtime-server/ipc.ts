import { createConnection, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { checkAborted, runtimeError } from "./types.js";

// One outstanding request per authenticated connection. A timed-out connection is never reused.
export class RuntimeIpc {
  private socket: Socket;
  private buffer = Buffer.alloc(0);
  private pending?: {
    id: string;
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
    if (this.buffer.length + chunk.length > 4 * 1024 * 1024) {
      this.fail(
        runtimeError("IPC_FRAME_LIMIT", "Runtime response exceeds 4 MiB")
      );
      this.socket.destroy();
      return;
    }
    this.buffer = Buffer.concat([this.buffer, chunk]);
    let nl: number;
    while ((nl = this.buffer.indexOf(10)) >= 0) {
      const line = this.buffer.subarray(0, nl);
      this.buffer = this.buffer.subarray(nl + 1);
      try {
        const value = JSON.parse(line.toString("utf8"));
        if (
          !this.pending ||
          value.id !== this.pending.id ||
          typeof value.ok !== "boolean"
        )
          throw runtimeError(
            "IPC_PROTOCOL",
            "Uncorrelated or invalid runtime response"
          );
        const pending = this.pending;
        this.pending = undefined;
        if (!value.ok)
          pending.reject(
            runtimeError(
              value.error?.code ?? "IPC_ERROR",
              String(value.error?.message ?? "Runtime operation failed")
            )
          );
        else if (
          !value.result ||
          typeof value.result !== "object" ||
          Array.isArray(value.result)
        )
          pending.reject(
            runtimeError(
              "IPC_PROTOCOL",
              "Runtime response result must be an object"
            )
          );
        else pending.resolve(value.result);
      } catch (error) {
        this.fail(error as Error);
        this.socket.destroy();
      }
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
    const id = randomUUID(),
      frame = JSON.stringify({ id, op, ...fields }) + "\n";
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
