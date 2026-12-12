import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Socket } from "node:net";
import { once } from "node:events";
import { RuntimeIpc } from "../apps/server/src/runtime-server/ipc.js";
import { JavaRcon } from "../apps/server/src/runtime-server/rcon.js";

// Synthetic loopback peers test framing only. They are never real-server acceptance.
async function peer(t: TestContext, receive: (socket: Socket) => void) {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
    receive(socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  });
  return (server.address() as { port: number }).port;
}
function frames(socket: Socket, accept: (frame: any) => void) {
  let text = "";
  socket.on("data", (chunk) => {
    text += chunk.toString();
    let end: number;
    while ((end = text.indexOf("\n")) >= 0) {
      const line = text.slice(0, end);
      text = text.slice(end + 1);
      accept(JSON.parse(line));
    }
  });
}
const signal = () => new AbortController().signal;

test(
  "transport only: RuntimeIpc correlates fragmented authenticated frames and preserves structured failures",
  { timeout: 5000 },
  async (t) => {
    const requests: any[] = [];
    const port = await peer(t, (socket) =>
      frames(socket, (frame) => {
        requests.push(frame);
        const response =
          frame.op === "denied"
            ? {
                id: frame.id,
                ok: false,
                error: {
                  code: "COMMAND_REJECTED",
                  message: "synthetic rejection",
                },
              }
            : {
                id: frame.id,
                ok: true,
                result: { transportFixture: true, echo: frame.op },
              };
        const bytes = Buffer.from(JSON.stringify(response) + "\n");
        socket.write(bytes.subarray(0, 9));
        setImmediate(() => socket.write(bytes.subarray(9)));
      })
    );
    const ipc = await RuntimeIpc.connect(port, signal());
    t.after(() => ipc.close());
    assert.deepEqual(
      await ipc.request("handshake", { token: "synthetic-token" }, signal()),
      { transportFixture: true, echo: "handshake" }
    );
    assert.equal(requests[0].token, "synthetic-token");
    assert.match(requests[0].id, /^[a-f0-9-]{36}$/);
    await assert.rejects(ipc.request("denied", {}, signal()), {
      code: "COMMAND_REJECTED",
    });
    assert.equal(
      (await ipc.request("get_tick", {}, signal())).echo,
      "get_tick"
    );
    assert.equal(new Set(requests.map((frame) => frame.id)).size, 3);
  }
);

for (const mode of [
  "wrong-id",
  "missing-ok",
  "malformed-json",
  "bad-result",
  "oversized",
  "truncated",
] as const) {
  test(
    "transport only: RuntimeIpc rejects " + mode + " promptly",
    { timeout: 5000 },
    async (t) => {
      const port = await peer(t, (socket) =>
        frames(socket, (frame) => {
          const response =
            mode === "wrong-id"
              ? JSON.stringify({ id: "wrong", ok: true, result: {} }) + "\n"
              : mode === "missing-ok"
              ? JSON.stringify({ id: frame.id, result: {} }) + "\n"
              : mode === "malformed-json"
              ? "{invalid}\n"
              : mode === "bad-result"
              ? JSON.stringify({ id: frame.id, ok: true, result: [] }) + "\n"
              : mode === "oversized"
              ? "x".repeat(64 * 1024 + 1)
              : '{"id":';
          if (mode === "truncated") socket.end(response);
          else socket.write(response);
        })
      );
      const ipc = await RuntimeIpc.connect(port, signal());
      t.after(() => ipc.close());
      await assert.rejects(ipc.request("get_tick", {}, signal(), 1000));
      if (mode !== "bad-result")
        await assert.rejects(ipc.request("get_tick", {}, signal(), 1000));
    }
  );
}

test(
  "transport only: pending IPC requests are bounded, abortable and never reused after timeout",
  { timeout: 5000 },
  async (t) => {
    const port = await peer(t, () => undefined);
    const ipc = await RuntimeIpc.connect(port, signal());
    t.after(() => ipc.close());
    await assert.rejects(
      ipc.request("large", { padding: "x".repeat(64 * 1024) }, signal()),
      { code: "IPC_FRAME_LIMIT" }
    );
    const timed = ipc.request("stalled", {}, signal(), 30);
    await assert.rejects(ipc.request("concurrent", {}, signal()), {
      code: "IPC_BUSY",
    });
    await assert.rejects(timed, { code: "IPC_TIMEOUT" });
    await assert.rejects(ipc.request("late", {}, signal()), {
      code: "IPC_CLOSED",
    });
    const controller = new AbortController();
    const other = await RuntimeIpc.connect(port, controller.signal);
    t.after(() => other.close());
    const aborted = other.request("stalled", {}, controller.signal);
    controller.abort();
    await assert.rejects(aborted, { code: "RUN_CANCELLED" });
    await assert.rejects(other.request("late", {}, signal()), {
      code: "IPC_CLOSED",
    });
  }
);

function packet(id: number, type: number, text = "") {
  const body = Buffer.from(text),
    frame = Buffer.alloc(body.length + 14);
  frame.writeInt32LE(body.length + 10);
  frame.writeInt32LE(id, 4);
  frame.writeInt32LE(type, 8);
  body.copy(frame, 12);
  return frame;
}
function rconFrames(
  socket: Socket,
  accept: (id: number, type: number, text: string) => void
) {
  let bytes = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    bytes = Buffer.concat([bytes, chunk]);
    while (bytes.length >= 4 && bytes.length >= bytes.readInt32LE() + 4) {
      const length = bytes.readInt32LE(),
        frame = bytes.subarray(4, length + 4);
      bytes = bytes.subarray(length + 4);
      accept(
        frame.readInt32LE(),
        frame.readInt32LE(4),
        frame.subarray(8, -2).toString()
      );
    }
  });
}

test(
  "transport only: Java RCON accepts fragmented auth and gathers all command packets before its ordered sentinel",
  { timeout: 5000 },
  async (t) => {
    const seen: string[] = [];
    const port = await peer(t, (socket) => {
      let responses = Promise.resolve();
      rconFrames(socket, (id, type, text) => {
        seen.push(text);
        const response =
          type === 3
            ? Buffer.concat([packet(id, 0), packet(id, 2)])
            : text
            ? Buffer.concat([
                packet(id, 0, "synthetic "),
                packet(id, 0, "command result"),
              ])
            : packet(id, 0);
        // Serialize fragmentation so later request bytes cannot interleave a frame.
        responses = responses.then(
          () =>
            new Promise<void>((resolve) => {
              socket.write(response.subarray(0, 3));
              setImmediate(() => {
                socket.write(response.subarray(3));
                resolve();
              });
            })
        );
      });
    });
    const rcon = await JavaRcon.connect(port, "synthetic-password", signal());
    t.after(() => rcon.close());
    assert.equal(
      await rcon.command("time query gametime", signal()),
      "synthetic command result"
    );
    assert.deepEqual(seen, ["synthetic-password", "time query gametime", ""]);
    await assert.rejects(rcon.command("x".repeat(32768), signal()), {
      code: "RCON_FRAME_LIMIT",
    });
  }
);

for (const mode of [
  "unauthorized",
  "wrong-id",
  "bad-length",
  "bad-type",
] as const) {
  test(
    "transport only: Java RCON fails closed on " + mode,
    { timeout: 5000 },
    async (t) => {
      const port = await peer(t, (socket) =>
        rconFrames(socket, (id) => {
          const response =
            mode === "bad-length"
              ? Buffer.from([1, 0, 0, 0])
              : packet(
                  mode === "unauthorized"
                    ? -1
                    : mode === "wrong-id"
                    ? id + 1
                    : id,
                  mode === "bad-type" ? 8 : 2
                );
          socket.write(response);
        })
      );
      await assert.rejects(
        JavaRcon.connect(port, "synthetic-password", signal()),
        {
          code: mode === "unauthorized" ? "RCON_UNAUTHORIZED" : "RCON_PROTOCOL",
        }
      );
    }
  );
}

async function fixture(reply: (request: any, socket: Socket) => void) {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    let input = "";
    socket.on("data", (chunk) => {
      input += chunk.toString();
      let index;
      while ((index = input.indexOf("\n")) >= 0) {
        const request = JSON.parse(input.slice(0, index));
        input = input.slice(index + 1);
        reply(request, socket);
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const signal = new AbortController().signal;
  const client = await RuntimeIpc.connect(
    (server.address() as any).port,
    signal
  );
  return {
    client,
    signal,
    async close() {
      client.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

test("IPC accepts fragmented responses above 64 KiB and resets its budget for the next request", async () => {
  const f = await fixture((request, socket) => {
    const frame =
      JSON.stringify({
        id: request.id,
        ok: true,
        result: { output: "x".repeat(100000) },
      }) + "\n";
    socket.write(frame.slice(0, 45000));
    socket.write(frame.slice(45000));
  });
  try {
    for (let i = 0; i < 2; i++)
      assert.equal(
        (await f.client.request("poll_run", {}, f.signal)).output.length,
        100000
      );
  } finally {
    await f.close();
  }
});

for (const [label, response] of [
  [
    "wrong correlation",
    (id: string) =>
      JSON.stringify({ id: "wrong", ok: true, result: {} }) + "\n",
  ],
  [
    "multiple frames",
    (id: string) =>
      [1, 2]
        .map(() => JSON.stringify({ id, ok: true, result: {} }) + "\n")
        .join(""),
  ],
  [
    "array result",
    (id: string) => JSON.stringify({ id, ok: true, result: [] }) + "\n",
  ],
  [
    "ambiguous error",
    (id: string) =>
      JSON.stringify({ id, ok: false, error: { message: "missing code" } }) +
      "\n",
  ],
] as const)
  test(`IPC rejects ${label} and never reuses the connection`, async () => {
    const f = await fixture((request, socket) =>
      socket.write(response(request.id))
    );
    try {
      await assert.rejects(f.client.request("poll_run", {}, f.signal), {
        code: "IPC_PROTOCOL",
      });
      await assert.rejects(f.client.request("get_tick", {}, f.signal));
    } finally {
      await f.close();
    }
  });

test("IPC bounds each complete response at 4 MiB", async () => {
  const f = await fixture((request, socket) =>
    socket.write(
      JSON.stringify({
        id: request.id,
        ok: true,
        result: { output: "x".repeat(4 * 1024 * 1024) },
      }) + "\n"
    )
  );
  try {
    await assert.rejects(f.client.request("poll_run", {}, f.signal), {
      code: "IPC_FRAME_LIMIT",
    });
  } finally {
    await f.close();
  }
});

test("IPC timeout closes its connection and reserved fields cannot override correlation", async () => {
  const f = await fixture(() => {});
  try {
    await assert.rejects(
      f.client.request("poll_run", { id: "injected" }, f.signal),
      { code: "IPC_PROTOCOL" }
    );
    await assert.rejects(f.client.request("poll_run", {}, f.signal, 20), {
      code: "IPC_TIMEOUT",
    });
    await assert.rejects(f.client.request("get_tick", {}, f.signal));
  } finally {
    await f.close();
  }
});
