import { once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";

export function frame(id: number, type: number, text: string | Buffer) {
  const bytes = typeof text === "string" ? Buffer.from(text) : text;
  const result = Buffer.alloc(bytes.length + 14);
  result.writeInt32LE(bytes.length + 10);
  result.writeInt32LE(id, 4);
  result.writeInt32LE(type, 8);
  bytes.copy(result, 12);
  return result;
}

export async function fixture(
  reply: (id: number, type: number, text: string, socket: Socket) => void,
  officialSingleRead = false,
) {
  const sockets = new Set<Socket>();
  let invalidReads = 0;
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on("data", chunk => {
      // Model RconClient.run's read(1460) length check, not a stream frame parser.
      // Explicit delayed-response tests also catch two writes delivered separately.
      if (officialSingleRead && (chunk.length < 14 || chunk.length > 1460 || chunk.readInt32LE() !== chunk.length - 4)) {
        invalidReads++;
        socket.destroy();
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= buffer.readInt32LE() + 4) {
        const size = buffer.readInt32LE(), body = buffer.subarray(4, size + 4);
        buffer = buffer.subarray(size + 4);
        reply(body.readInt32LE(), body.readInt32LE(4), body.subarray(8, body.length - 2).toString(), socket);
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as AddressInfo).port,
    get invalidReads() { return invalidReads; },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(done => server.close(() => done()));
    },
  };
}
