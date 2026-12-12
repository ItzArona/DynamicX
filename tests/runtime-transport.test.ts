import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Socket } from "node:net";
import { once } from "node:events";
import { RuntimeIpc } from "../apps/server/src/runtime-server/ipc.js";

async function fixture(reply: (request: any, socket: Socket) => void) {
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket); socket.on("error", () => {}); socket.on("close", () => sockets.delete(socket));
    let input = "";
    socket.on("data", chunk => {
      input += chunk.toString();
      let index;
      while ((index = input.indexOf("\n")) >= 0) {
        const request = JSON.parse(input.slice(0, index)); input = input.slice(index + 1); reply(request, socket);
      }
    });
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const signal = new AbortController().signal;
  const client = await RuntimeIpc.connect((server.address() as any).port, signal);
  return { client, signal, async close() { client.close(); for (const socket of sockets) socket.destroy(); await new Promise<void>(done => server.close(() => done())); } };
}

test("IPC accepts fragmented responses above 64 KiB and resets its budget for the next request", async () => {
  const f = await fixture((request, socket) => {
    const frame = JSON.stringify({ id: request.id, ok: true, result: { output: "x".repeat(100000) } }) + "\n";
    socket.write(frame.slice(0, 45000)); socket.write(frame.slice(45000));
  });
  try { for (let i = 0; i < 2; i++) assert.equal((await f.client.request("poll_run", {}, f.signal)).output.length, 100000); }
  finally { await f.close(); }
});

for (const [label, response] of [
  ["wrong correlation", (id: string) => JSON.stringify({ id: "wrong", ok: true, result: {} }) + "\n"],
  ["multiple frames", (id: string) => [1, 2].map(() => JSON.stringify({ id, ok: true, result: {} }) + "\n").join("")],
  ["array result", (id: string) => JSON.stringify({ id, ok: true, result: [] }) + "\n"],
  ["ambiguous error", (id: string) => JSON.stringify({ id, ok: false, error: { message: "missing code" } }) + "\n"],
] as const) test(`IPC rejects ${label} and never reuses the connection`, async () => {
  const f = await fixture((request, socket) => socket.write(response(request.id)));
  try { await assert.rejects(f.client.request("poll_run", {}, f.signal), { code: "IPC_PROTOCOL" }); await assert.rejects(f.client.request("get_tick", {}, f.signal)); }
  finally { await f.close(); }
});

test("IPC bounds each complete response at 4 MiB", async () => {
  const f = await fixture((request, socket) => socket.write(JSON.stringify({ id: request.id, ok: true, result: { output: "x".repeat(4 * 1024 * 1024) } }) + "\n"));
  try { await assert.rejects(f.client.request("poll_run", {}, f.signal), { code: "IPC_FRAME_LIMIT" }); }
  finally { await f.close(); }
});

test("IPC timeout closes its connection and reserved fields cannot override correlation", async () => {
  const f = await fixture(() => {});
  try {
    await assert.rejects(f.client.request("poll_run", { id: "injected" }, f.signal), { code: "IPC_PROTOCOL" });
    await assert.rejects(f.client.request("poll_run", {}, f.signal, 20), { code: "IPC_TIMEOUT" });
    await assert.rejects(f.client.request("get_tick", {}, f.signal));
  } finally { await f.close(); }
});
