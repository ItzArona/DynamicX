import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { zipSync } from "fflate";
import { RuntimeInstance } from "../apps/server/src/runtime-server/instance.js";
import { redactRuntimeText, redactRuntimeValue, runtimeIsolation } from "../apps/server/src/runtime-server/privacy.js";

test("only the owned copy disables uploads and rewrites session UDP ports; split stdout secrets never persist", async () => {
  const source = await mkdtemp(join(tmpdir(), "dynamicx-source-test-"));
  const configPath = join(source, "mods/LeviLamina/config/Config.json");
  const original = JSON.stringify({ version: 43, modules: { crashLogger: { enabled: true, uploadToSentry: true } }, targeted: { enableStatistics: true }, keep: "value" });
  const properties = "transport=nethernet\nserver-port=29460\nserver-udp-ports=127.0.0.1:29460:29460\n";
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, original);
  await writeFile(join(source, "server.properties"), properties);
  const logs: string[] = [];
  let instance: RuntimeInstance | undefined;
  try {
    instance = await RuntimeInstance.prepare({ source, artifacts: [], commandRelative: true, command: "unused.exe", args: [], profile: { kind: "bedrock-ll" } } as any, "test", { bytes: Buffer.from(zipSync({ "level.dat": Buffer.from([1]) })) }, {}, new AbortController().signal, async text => { logs.push(text); });
    const copied = JSON.parse(await readFile(join(instance.root, "mods/LeviLamina/config/Config.json"), "utf8"));
    assert.equal(copied.targeted.enableStatistics, false);
    assert.equal(copied.modules.crashLogger.uploadToSentry, false);
    assert.equal(copied.modules.crashLogger.enabled, true);
    assert.equal(copied.keep, "value");
    const props = await readFile(join(instance.root, "server.properties"), "utf8");
    const port = props.match(/^server-port=(\d+)$/m)![1];
    assert.ok(props.includes(`server-udp-ports=127.0.0.1:${port}:${port}`));
    assert.match(props, /^online-mode=true$/m);
    const raw = instance as any;
    raw.appendLog("stdout", Buffer.from("rcon.password=" + instance.token.slice(0, 15)));
    raw.appendLog("stdout", Buffer.from(instance.token.slice(15) + "\n"));
    raw.appendLog("stderr", Buffer.from("echo " + instance.token.slice(0, 23)));
    raw.appendLog("stderr", Buffer.from(instance.token.slice(23)));
    const root = instance.root;
    const secret = instance.token;
    assert.equal((await instance.stop()).cleaned, true);
    instance = undefined;
    assert.ok(logs.join(" ").includes("[REDACTED]"));
    assert.ok(!logs.join(" ").includes(secret));
    await assert.rejects(access(root));
    assert.equal(await readFile(configPath, "utf8"), original);
    assert.equal(await readFile(join(source, "server.properties"), "utf8"), properties);
  } finally { await instance?.stop(); await rm(source, { recursive: true, force: true }); }
});

test("retained payloads redact transport credentials without claiming a network sandbox", () => {
  const secret = "a".repeat(64);
  const value = redactRuntimeValue({ token: secret, output: `echo ${secret}`, config: { "rcon.password": "another" } }, secret);
  assert.ok(!JSON.stringify(value).includes(secret));
  assert.equal(value.config["rcon.password"], "[REDACTED]");
  assert.equal(redactRuntimeText("DYNAMICX_REHEARSAL_IPC_TOKEN=another"), "DYNAMICX_REHEARSAL_IPC_TOKEN=[REDACTED]");
  assert.equal(runtimeIsolation.networkSandbox, false);
  assert.equal(runtimeIsolation.hostSecuritySandbox, false);
});
