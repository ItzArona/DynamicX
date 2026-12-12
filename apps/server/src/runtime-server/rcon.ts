import { createConnection, type Socket } from 'node:net';
import { checkAborted, runtimeError } from './types.js';

export class JavaRcon {
  private socket: Socket;
  private buffer = Buffer.alloc(0);
  private id = 0;
  private pending?: { id: number; type: number; accept: (text: string) => void; reject: (error: Error) => void };
  private failure?: Error;
  private constructor(port: number) {
    this.socket = createConnection({ host: '127.0.0.1', port });
    this.socket.on('data', chunk => this.receive(chunk));
    this.socket.on('error', error => this.fail(error));
    this.socket.on('close', () => this.fail(runtimeError('RCON_CLOSED', 'Java RCON closed')));
  }
  static async connect(port: number, password: string, signal: AbortSignal): Promise<JavaRcon> {
    const client = new JavaRcon(port);
    try { await client.send(3, password, signal); return client; }
    catch (error) { client.close(); throw error; }
  }
  private fail(error: Error): void { this.failure ??= error; this.pending?.reject(error); this.pending = undefined; }
  private receive(chunk: Buffer): void {
    if (this.buffer.length + chunk.length > 1024 * 1024) { this.fail(runtimeError('RCON_FRAME_LIMIT', 'Java RCON response exceeds bound')); this.close(); return; }
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const size = this.buffer.readInt32LE();
      if (size < 10 || size > 1024 * 1024) { this.fail(runtimeError('RCON_PROTOCOL', 'Invalid RCON packet length')); this.close(); return; }
      if (this.buffer.length < size + 4) return;
      const packet = this.buffer.subarray(4, size + 4); this.buffer = this.buffer.subarray(size + 4);
      const id = packet.readInt32LE(0), type = packet.readInt32LE(4), pending = this.pending;
      if (id === -1) { this.fail(runtimeError('RCON_UNAUTHORIZED', 'Java RCON authentication rejected')); this.close(); return; }
      if (!pending || id !== pending.id) { this.fail(runtimeError('RCON_PROTOCOL', 'Uncorrelated RCON response')); this.close(); return; }
      // Minecraft may send an empty response-value packet before the auth response.
      if (pending.type === 3 && type === 0) continue;
      if (packet.at(-1) !== 0 || packet.at(-2) !== 0 || type !== (pending.type === 3 ? 2 : 0)) {
        this.fail(runtimeError('RCON_PROTOCOL', 'Invalid RCON response')); this.close(); return;
      }
      this.pending = undefined; pending.accept(packet.subarray(8, packet.length - 2).toString('utf8'));
    }
  }
  private send(type: number, body: string, signal: AbortSignal): Promise<string> {
    checkAborted(signal);
    if (this.failure) return Promise.reject(this.failure);
    if (this.pending) return Promise.reject(runtimeError('RCON_BUSY', 'Await the previous Java command'));
    const bytes = Buffer.from(body), id = ++this.id;
    if (bytes.length > 32767 || body.includes('\0')) return Promise.reject(runtimeError('RCON_FRAME_LIMIT', 'Java command exceeds its bound'));
    const frame = Buffer.alloc(bytes.length + 14); frame.writeInt32LE(bytes.length + 10); frame.writeInt32LE(id, 4); frame.writeInt32LE(type, 8); bytes.copy(frame, 12);
    return new Promise((resolve, reject) => {
      const done = (error?: Error, text = '') => {
        clearTimeout(timer); signal.removeEventListener('abort', abort); this.pending = undefined;
        if (error) reject(error); else resolve(text);
      };
      const abort = () => { done(runtimeError('RUN_CANCELLED', 'Java command cancelled')); this.close(); };
      const timer = setTimeout(() => { done(runtimeError('RCON_TIMEOUT', 'Java RCON operation timed out')); this.close(); }, 7000);
      this.pending = { id, type, accept: text => done(undefined, text), reject: error => done(error) };
      signal.addEventListener('abort', abort, { once: true });
      this.socket.write(frame, error => { if (error) { done(error); this.close(); } });
      if (signal.aborted) abort();
    });
  }
  command(command: string, signal: AbortSignal): Promise<string> { return this.send(2, command, signal); }
  close(): void { this.socket.destroy(); this.fail(runtimeError('RCON_CLOSED', 'Java RCON closed')); }
}
