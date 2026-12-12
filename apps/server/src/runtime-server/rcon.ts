import { createConnection, type Socket } from "node:net";
import { checkAborted, runtimeError } from "./types.js";

export class JavaRcon {
  private socket: Socket;
  private buffer = Buffer.alloc(0);
  private id = 0;
  private pending?: {
    id: number;
    type: number;
    markerId?: number;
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
      // Vanilla's empty-command reply is an ordered sentinel after all fragments of the actual command.
      if (id === pending.markerId) {
        if (type !== 0) {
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
    if (bytes.length > 32767 || /[\r\n\0]/.test(body))
      return Promise.reject(
        runtimeError("RCON_FRAME_LIMIT", "Java command exceeds its bound")
      );
    const frame = this.frame(id, type, bytes);
    const request =
      markerId === undefined
        ? frame
        : Buffer.concat([frame, this.frame(markerId, 2, Buffer.alloc(0))]);
    return new Promise((resolve, reject) => {
      const done = (error?: Error, text = "") => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        this.pending = undefined;
        if (error) reject(error);
        else resolve(text);
      };
      const abort = () => {
        done(runtimeError("RUN_CANCELLED", "Java command cancelled"));
        this.close();
      };
      const timer = setTimeout(() => {
        done(runtimeError("RCON_TIMEOUT", "Java RCON operation timed out"));
        this.close();
      }, 7000);
      this.pending = {
        id,
        type,
        markerId,
        chunks: [],
        bytes: 0,
        accept: (text) => done(undefined, text),
        reject: (error) => done(error),
      };
      signal.addEventListener("abort", abort, { once: true });
      this.socket.write(request, (error) => {
        if (error) {
          done(error);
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
