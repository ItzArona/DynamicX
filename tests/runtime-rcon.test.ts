import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createConnection } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import {
  JavaRcon,
  MAX_JAVA_RCON_COMMAND_BYTES,
} from "../apps/server/src/runtime-server/rcon.js";
import { fixture, frame } from "./support/rcon-fixture.js";
import { officialRconFixture } from "./support/official-rcon.js";

const signal = () => new AbortController().signal;

test("Java RCON authenticates and aggregates multipart results through ordered command sentinels", async () => {
  const text = "x".repeat(9000);
  const f = await fixture((id, type, command, socket) => {
    if (type === 3) {
      assert.equal(command, "private-password");
      socket.write(frame(id, 0, ""));
      socket.write(frame(id, 2, ""));
    } else if (!command)
      socket.write(frame(id, 0, "Unknown or incomplete command"));
    else {
      const result = Buffer.concat([
        frame(id, 0, text.slice(0, 4096)),
        frame(id, 0, text.slice(4096, 8192)),
        frame(id, 0, text.slice(8192)),
      ]);
      socket.write(result.subarray(0, 23));
      socket.write(result.subarray(23));
    }
  });
  let client: JavaRcon | undefined;
  try {
    client = await JavaRcon.connect(f.port, "private-password", signal());
    for (let count = 0; count < 2; count++)
      assert.equal(
        await client.command("data get block 0 4 0", signal()),
        text
      );
  } finally {
    client?.close();
    await f.close();
  }
});

test("official single-read fixture rejects concatenated requests before executing the command", async () => {
  let callbacks = 0;
  const f = await fixture(() => callbacks++, true);
  const socket = createConnection({ host: "127.0.0.1", port: f.port });
  try {
    await once(socket, "connect");
    const closed = once(socket, "close");
    // Corked separate writes still coalesce: two writes alone do not repair Vanilla.
    socket.cork();
    socket.write(frame(1, 2, "list"));
    socket.write(frame(2, 2, ""));
    socket.uncork();
    await closed;
    assert.equal(f.invalidReads, 1);
    assert.equal(callbacks, 0);
  } finally {
    socket.destroy();
    await f.close();
  }
});

test("Java RCON waits for a complete correlated first reply before sending one sentinel; delayed multipart output is retained", async () => {
  const bytes = Buffer.from("a".repeat(4095) + "\u20ac" + "z".repeat(8192));
  let responseSent = false,
    sentinels = 0,
    commands = 0;
  let finishOutput: (() => void) | undefined;
  const timers: NodeJS.Timeout[] = [];
  const f = await fixture((id, type, command, socket) => {
    if (type === 3) {
      socket.write(frame(id, 2, ""));
      return;
    }
    if (!command) {
      assert.equal(
        responseSent,
        true,
        "no sentinel may precede a correlated response, even in a separate TCP read"
      );
      sentinels++;
      finishOutput?.();
      socket.write(frame(id, 0, "Unknown or incomplete command"));
      return;
    }
    commands++;
    responseSent = false;
    const first = frame(id, 0, bytes.subarray(0, 4096));
    socket.write(first.subarray(0, 13));
    timers.push(
      setTimeout(() => {
        responseSent = true;
        socket.write(first.subarray(13));
      }, 40)
    );
    // Queue the remaining output before the marker reply, even if the marker arrives now.
    finishOutput = () => {
      socket.write(frame(id, 0, bytes.subarray(4096, 8192)));
      socket.write(frame(id, 0, bytes.subarray(8192)));
    };
  }, true);
  let client: JavaRcon | undefined;
  try {
    client = await JavaRcon.connect(f.port, "password", signal());
    for (let count = 0; count < 2; count++)
      assert.equal(
        await client.command("data get block 0 4 0", signal()),
        bytes.toString("utf8")
      );
    assert.equal(commands, 2);
    assert.equal(sentinels, 2);
    assert.equal(f.invalidReads, 0);
  } finally {
    for (const timer of timers) clearTimeout(timer);
    client?.close();
    await f.close();
  }
});

test("Java RCON accepts 1446 UTF-8 bytes including exact multibyte boundary but never writes oversized commands", async () => {
  const received: string[] = [];
  const f = await fixture((id, type, command, socket) => {
    if (type === 3) {
      socket.write(frame(id, 2, ""));
      return;
    }
    received.push(command);
    socket.write(frame(id, 0, command ? "ok" : "Unknown command"));
  }, true);
  let client: JavaRcon | undefined;
  try {
    assert.equal(MAX_JAVA_RCON_COMMAND_BYTES, 1446);
    client = await JavaRcon.connect(f.port, "password", signal());
    for (const command of ["a".repeat(1446), "\u20ac".repeat(482)])
      assert.equal(await client.command(command, signal()), "ok");
    for (const command of [
      "a".repeat(1447),
      "\u20ac".repeat(482) + "a",
      "say a\nb",
      "say a\rb",
      "say a\0b",
    ]) {
      await assert.rejects(client.command(command, signal()), {
        code: "RCON_FRAME_LIMIT",
      });
    }
    assert.deepEqual(received, [
      "a".repeat(1446),
      "",
      "\u20ac".repeat(482),
      "",
    ]);
    assert.equal(
      await client.command("list", signal()),
      "ok",
      "invalid local input does not poison a healthy connection"
    );
    assert.equal(f.invalidReads, 0);
  } finally {
    client?.close();
    await f.close();
  }
});

test("Java RCON rejects a bad authentication id", async () => {
  const f = await fixture((_id, _type, _text, socket) =>
    socket.write(frame(-1, 2, ""))
  );
  try {
    await assert.rejects(JavaRcon.connect(f.port, "password", signal()), {
      code: "RCON_UNAUTHORIZED",
    });
  } finally {
    await f.close();
  }
});

for (const mode of [
  "wrong-id",
  "wrong-type",
  "bad-terminator",
  "early-sentinel",
  "bad-sentinel",
  "too-large",
] as const)
  test(`Java RCON rejects ${mode} command output and closes the connection`, async () => {
    const f = await fixture((id, type, command, socket) => {
      if (type === 3) {
        socket.write(frame(id, 2, ""));
        return;
      }
      if (!command) {
        if (mode === "bad-sentinel") socket.write(frame(id, 2, ""));
        return;
      }
      if (mode === "too-large") {
        socket.write(frame(id, 0, "x".repeat(256 * 1024 + 1)));
        return;
      }
      if (mode === "early-sentinel") {
        socket.write(frame(id + 1, 0, ""));
        return;
      }
      const packet = frame(
        mode === "wrong-id" ? id + 100 : id,
        mode === "wrong-type" ? 2 : 0,
        "output"
      );
      if (mode === "bad-terminator") packet[packet.length - 1] = 1;
      socket.write(packet);
    });
    let client: JavaRcon | undefined;
    try {
      client = await JavaRcon.connect(f.port, "password", signal());
      await assert.rejects(client.command("list", signal()), {
        code: mode === "too-large" ? "RCON_FRAME_LIMIT" : "RCON_PROTOCOL",
      });
      await assert.rejects(client.command("list", signal()));
    } finally {
      client?.close();
      await f.close();
    }
  });

test("Java RCON keeps the exact 256 KiB aggregate bound and accepts empty command output", async () => {
  let markerReplies = 0;
  const f = await fixture((id, type, command, socket) => {
    if (type === 3) {
      socket.write(frame(id, 2, ""));
      return;
    }
    if (!command) {
      markerReplies++;
      socket.write(frame(id, 0, "marker"));
      return;
    }
    const bytes =
      command === "empty" ? Buffer.alloc(0) : Buffer.alloc(256 * 1024, "x");
    if (!bytes.length) socket.write(frame(id, 0, ""));
    for (let offset = 0; offset < bytes.length; offset += 4096)
      socket.write(frame(id, 0, bytes.subarray(offset, offset + 4096)));
  }, true);
  let client: JavaRcon | undefined;
  try {
    client = await JavaRcon.connect(f.port, "password", signal());
    assert.equal((await client.command("large", signal())).length, 256 * 1024);
    assert.equal(await client.command("empty", signal()), "");
    assert.equal(markerReplies, 2);
  } finally {
    client?.close();
    await f.close();
  }
});

for (const phase of ["first-response", "sentinel"] as const)
  test(`Java RCON cancellation during ${phase} fails closed without premature sentinels`, async () => {
    let notify!: () => void;
    const reached = new Promise<void>((resolve) => {
      notify = resolve;
    });
    const commands: string[] = [];
    const f = await fixture((id, type, command, socket) => {
      if (type === 3) {
        socket.write(frame(id, 2, ""));
        return;
      }
      commands.push(command);
      if (phase === "sentinel" && command)
        socket.write(frame(id, 0, "partial"));
      else notify();
    }, true);
    let client: JavaRcon | undefined;
    try {
      client = await JavaRcon.connect(f.port, "password", signal());
      const controller = new AbortController();
      const pending = client.command("list", controller.signal);
      const rejected = assert.rejects(pending, { code: "RUN_CANCELLED" });
      await reached;
      controller.abort();
      await rejected;
      await assert.rejects(client.command("list", signal()), {
        code: "RUN_CANCELLED",
      });
      assert.deepEqual(
        commands,
        phase === "first-response" ? ["list"] : ["list", ""]
      );
    } finally {
      client?.close();
      await f.close();
    }
  });

for (const phase of ["first-response", "sentinel"] as const)
  test(
    `Java RCON absolute deadline during ${phase} fails closed`,
    { timeout: 10000 },
    async () => {
      let commands = 0;
      const f = await fixture((id, type, command, socket) => {
        if (type === 3) {
          socket.write(frame(id, 2, ""));
          return;
        }
        commands++;
        if (phase === "sentinel" && command)
          socket.write(frame(id, 0, "partial"));
      }, true);
      let client: JavaRcon | undefined;
      try {
        client = await JavaRcon.connect(f.port, "password", signal());
        const pending = client.command("list", signal());
        await assert.rejects(client.command("list", signal()), {
          code: "RCON_BUSY",
        });
        await assert.rejects(pending, { code: "RCON_TIMEOUT" });
        await assert.rejects(client.command("list", signal()), {
          code: "RCON_TIMEOUT",
        });
        assert.equal(commands, phase === "first-response" ? 1 : 2);
      } finally {
        client?.close();
        await f.close();
      }
    }
  );

test("Java RCON pre-aborted command is not sent", async () => {
  let commands = 0;
  const f = await fixture((id, type, _command, socket) => {
    if (type === 3) socket.write(frame(id, 2, ""));
    else commands++;
  }, true);
  let client: JavaRcon | undefined;
  try {
    client = await JavaRcon.connect(f.port, "password", signal());
    const controller = new AbortController();
    controller.abort();
    assert.throws(
      () => client!.command("list", controller.signal),
      (error) => error === controller.signal.reason
    );
    await delay(10);
    assert.equal(commands, 0);
  } finally {
    client?.close();
    await f.close();
  }
});

test(
  "original signed Minecraft 1.21.1 RconClient rejects the old coalesced send and accepts gated commands and multipart output (protocol only)",
  { timeout: 90000 },
  async (t) => {
    const f = await officialRconFixture();
    if (!f) {
      t.skip(
        "Original MinecraftJava-Resources/1.21.1-server.jar absent; set DYNAMICX_RCON_OFFICIAL_JAR and DYNAMICX_RCON_JAVA_HOME for signed official-class regression, not game acceptance"
      );
      return;
    }
    let client: JavaRcon | undefined;
    const socket = createConnection({ host: "127.0.0.1", port: f.port });
    socket.on("error", () => {});
    try {
      await once(socket, "connect");
      const authentication = once(socket, "data");
      socket.write(frame(100, 3, "private-password"));
      const [auth] = await authentication;
      assert.equal(auth.readInt32LE(4), 100);
      assert.equal(auth.readInt32LE(8), 2);
      const closed = once(socket, "close");
      socket.write(
        Buffer.concat([frame(101, 2, "time query gametime"), frame(102, 2, "")])
      );
      await closed;

      client = await JavaRcon.connect(f.port, "private-password", signal());
      assert.equal(
        await client.command("time query gametime", signal()),
        "The time is 12345"
      );
      assert.equal(
        await client.command("multipart", signal()),
        "x".repeat(9000)
      );
      assert.equal(
        await client.command("a".repeat(1446), signal()),
        "bytes=1446"
      );
      assert.equal(
        await client.command("\u20ac".repeat(482), signal()),
        "bytes=1446"
      );
      await assert.rejects(client.command("a".repeat(1447), signal()), {
        code: "RCON_FRAME_LIMIT",
      });
      await assert.rejects(
        client.command("\u20ac".repeat(482) + "a", signal()),
        { code: "RCON_FRAME_LIMIT" }
      );
      client.close();
      await f.close();
      assert.match(
        f.output,
        /PROBE_READY port=\d+ class=avj signers=[1-9]\d* jars=\d+/
      );
      assert.match(f.output, /PROBE_DONE commands=8 connections=2/);
      assert.equal(
        (f.output.match(/PROBE_COMMAND bytes=/g) ?? []).length,
        8,
        "old send executes zero callbacks; each fixed command plus its sentinel executes once"
      );
      t.diagnostic(
        `Actual original signed avj protocol class exercised; no game world started. Original jar SHA256=${
          f.jarSha256
        }; ${f.javaVersion.split("\n")[0]}`
      );
    } finally {
      socket.destroy();
      client?.close();
      await f.close();
    }
  }
);
