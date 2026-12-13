import { createConnection, type Socket } from "node:net";
import { checkAborted, runtimeError } from "./types.js";

export const MAX_JAVA_RCON_COMMAND_BYTES = 1446;

export class JavaRcon {
  private socket: Socket;
  private buffer = Buffer.alloc(0);
  private id = 0;
  private pending?: {
    id: number;
    type: number;
    markerId?: number;
    markerSent: boolean;
    chunks: Buffer[];
    bytes: number;
    accept: (text: string) => void;
    reject: (error: Error) => void;
  };
  private failure?: Error;
  private constructor(port: number) {
    this.socket = createConnection({ host: "127.0.0.1", port });
    this.socket.on("data", (chunk) => this.receive(chunk));
    this.socket.on("error", (error) => this.fail(error));
    this.socket.on("close", () =>
      this.fail(runtimeError("RCON_CLOSED", "Java RCON closed"))
    );
  }
  static async connect(
    port: number,
    password: string,
    signal: AbortSignal
  ): Promise<JavaRcon> {
    checkAborted(signal);
    const client = new JavaRcon(port);
    try {
      await client.send(3, password, signal);
      return client;
    } catch (error) {
      client.close();
      throw error;
    }
  }
  private fail(error: Error): void {
    this.failure ??= error;
    this.pending?.reject(error);
    this.pending = undefined;
  }
  private receive(chunk: Buffer): void {
    if (this.buffer.length + chunk.length > 1024 * 1024) {
      this.fail(
        runtimeError("RCON_FRAME_LIMIT", "Java RCON response exceeds bound")
      );
      this.close();
      return;
    }
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const size = this.buffer.readInt32LE();
      if (size < 10 || size > 1024 * 1024) {
        this.fail(runtimeError("RCON_PROTOCOL", "Invalid RCON packet length"));
        this.close();
        return;
      }
      if (this.buffer.length < size + 4) return;
      const packet = this.buffer.subarray(4, size + 4);
      this.buffer = this.buffer.subarray(size + 4);
      const id = packet.readInt32LE(0),
        type = packet.readInt32LE(4),
        pending = this.pending;
      if (id === -1) {
        this.fail(
          runtimeError("RCON_UNAUTHORIZED", "Java RCON authentication rejected")
        );
        this.close();
        return;
      }
      if (
        !pending ||
        (id !== pending.id && id !== pending.markerId) ||
        packet.at(-1) !== 0 ||
        packet.at(-2) !== 0
      ) {
        this.fail(
          runtimeError("RCON_PROTOCOL", "Uncorrelated or invalid RCON response")
        );
        this.close();
        return;
      }
      // The empty-command reply follows every fragment, not just the first one.
      if (id === pending.markerId) {
        if (!pending.markerSent || type !== 0) {
          this.fail(runtimeError("RCON_PROTOCOL", "Invalid RCON sentinel"));
          this.close();
          return;
        }
        this.pending = undefined;
        pending.accept(Buffer.concat(pending.chunks).toString("utf8"));
        continue;
      }
      if (pending.type === 3 && type === 0) continue;
      if (type !== (pending.type === 3 ? 2 : 0)) {
        this.fail(runtimeError("RCON_PROTOCOL", "Invalid RCON response type"));
        this.close();
        return;
      }
      if (pending.type === 3) {
        this.pending = undefined;
        pending.accept("");
        continue;
      }
      const body = packet.subarray(8, packet.length - 2);
      pending.bytes += body.length;
      if (pending.bytes > 256 * 1024) {
        this.fail(
          runtimeError(
            "RCON_FRAME_LIMIT",
            "Java command output exceeds 256 KiB"
          )
        );
        this.close();
        return;
      }
      pending.chunks.push(body);
      if (!pending.markerSent && pending.markerId !== undefined) {
        // Vanilla reads one request per read(1460), rejecting coalesced frames.
        // A correlated response proves the command was consumed before this write.
        pending.markerSent = true;
        this.socket.write(
          this.frame(pending.markerId, 2, Buffer.alloc(0)),
          (error) => {
            if (error) {
              this.fail(error);
              this.close();
            }
          }
        );
      }
    }
  }
  private frame(id: number, type: number, bytes: Buffer): Buffer {
    const frame = Buffer.alloc(bytes.length + 14);
    frame.writeInt32LE(bytes.length + 10);
    frame.writeInt32LE(id, 4);
    frame.writeInt32LE(type, 8);
    bytes.copy(frame, 12);
    return frame;
  }
  private send(
    type: number,
    body: string,
    signal: AbortSignal
  ): Promise<string> {
    checkAborted(signal);
    if (this.failure) return Promise.reject(this.failure);
    if (this.pending)
      return Promise.reject(
        runtimeError("RCON_BUSY", "Await the previous Java command")
      );
    const bytes = Buffer.from(body),
      id = ++this.id,
      markerId = type === 2 ? ++this.id : undefined;
    // Official Java RCON has a 1460-byte single-read budget, including 14 framing bytes.
    if (bytes.length > MAX_JAVA_RCON_COMMAND_BYTES || /[\r\n\0]/.test(body))
      return Promise.reject(
        runtimeError("RCON_FRAME_LIMIT", "Java command exceeds its bound")
      );
    const frame = this.frame(id, type, bytes);
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (error?: Error, text = "") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        this.pending = undefined;
        if (error) reject(error);
        else resolve(text);
      };
      const abort = () => {
        this.fail(runtimeError("RUN_CANCELLED", "Java command cancelled"));
        this.close();
      };
      const timer = setTimeout(() => {
        this.fail(
          runtimeError("RCON_TIMEOUT", "Java RCON operation timed out")
        );
        this.close();
      }, 7000);
      this.pending = {
        id,
        type,
        markerId,
        markerSent: false,
        chunks: [],
        bytes: 0,
        accept: (text) => done(undefined, text),
        reject: (error) => done(error),
      };
      signal.addEventListener("abort", abort, { once: true });
      this.socket.write(frame, (error) => {
        if (error) {
          this.fail(error);
          this.close();
        }
      });
      if (signal.aborted) abort();
    });
  }
  command(command: string, signal: AbortSignal): Promise<string> {
    return this.send(2, command, signal);
  }
  close(): void {
    this.socket.destroy();
    this.fail(runtimeError("RCON_CLOSED", "Java RCON closed"));
  }
}
