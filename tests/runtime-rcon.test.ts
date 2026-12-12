import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { JavaRcon } from "../apps/server/src/runtime-server/rcon.js";

function frame(id: number, type: number, text: string) {
  const bytes = Buffer.from(text), result = Buffer.alloc(bytes.length + 14);
  result.writeInt32LE(bytes.length + 10); result.writeInt32LE(id, 4); result.writeInt32LE(type, 8); bytes.copy(result, 12);
  return result;
}
async function fixture(reply: (id: number, type: number, text: string, socket: Socket) => void) {
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket); socket.on("error", () => {}); socket.on("close", () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on("data", chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= buffer.readInt32LE() + 4) {
        const size = buffer.readInt32LE(), body = buffer.subarray(4, size + 4); buffer = buffer.subarray(size + 4);
        reply(body.readInt32LE(), body.readInt32LE(4), body.subarray(8, body.length - 2).toString(), socket);
      }
    });
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  return { port: (server.address() as any).port, async close() { for (const socket of sockets) socket.destroy(); await new Promise<void>(done => server.close(() => done())); } };
}

test("Java RCON authenticates and aggregates multipart results through ordered command sentinels", async () => {
  const text = "x".repeat(9000);
  const f = await fixture((id, type, command, socket) => {
    if (type === 3) { assert.equal(command, "private-password"); socket.write(frame(id, 0, "")); socket.write(frame(id, 2, "")); }
    else if (!command) socket.write(frame(id, 0, "Unknown or incomplete command"));
    else {
      const result = Buffer.concat([frame(id, 0, text.slice(0, 4096)), frame(id, 0, text.slice(4096, 8192)), frame(id, 0, text.slice(8192))]);
      socket.write(result.subarray(0, 23)); socket.write(result.subarray(23));
    }
  });
  let client: JavaRcon | undefined;
  try {
    client = await JavaRcon.connect(f.port, "private-password", new AbortController().signal);
    for (let count = 0; count < 2; count++) assert.equal(await client.command("data get block 0 4 0", new AbortController().signal), text);
  } finally { client?.close(); await f.close(); }
});

test("Java RCON rejects a bad authentication id", async () => {
  const f = await fixture((_id, _type, _text, socket) => socket.write(frame(-1, 2, "")));
  try { await assert.rejects(JavaRcon.connect(f.port, "password", new AbortController().signal), { code: "RCON_UNAUTHORIZED" }); }
  finally { await f.close(); }
});

for (const mode of ["wrong-id", "wrong-type", "bad-terminator", "too-large"] as const) test(`Java RCON rejects ${mode} command output and closes the connection`, async () => {
  const f = await fixture((id, type, command, socket) => {
    if (type === 3) { socket.write(frame(id, 2, "")); return; }
    if (!command) return;
    if (mode === "too-large") { socket.write(frame(id, 0, "x".repeat(256 * 1024 + 1))); return; }
    const packet = frame(mode === "wrong-id" ? id + 100 : id, mode === "wrong-type" ? 2 : 0, "output");
    if (mode === "bad-terminator") packet[packet.length - 1] = 1;
    socket.write(packet);
  });
  let client: JavaRcon | undefined;
  try {
    client = await JavaRcon.connect(f.port, "password", new AbortController().signal);
    await assert.rejects(client.command("list", new AbortController().signal), { code: mode === "too-large" ? "RCON_FRAME_LIMIT" : "RCON_PROTOCOL" });
    await assert.rejects(client.command("list", new AbortController().signal));
  } finally { client?.close(); await f.close(); }
});
