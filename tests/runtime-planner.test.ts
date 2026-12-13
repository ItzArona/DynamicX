import test from "node:test";
import assert from "node:assert/strict";
import { planRuntimeScenario } from "../apps/server/src/runtime-server/runner.js";
import { MAX_JAVA_RCON_COMMAND_BYTES } from "../apps/server/src/runtime-server/rcon.js";
import type { RunnerContext } from "../apps/server/src/rehearsal/types.js";
import { makeProject } from "./support/rehearsal-fixtures.js";

test("planner only: Java scheduled UTF-8 commands use the transport's 1446-byte budget", () => {
  const project = makeProject("1.21.1");
  const plan = (command: string) => planRuntimeScenario({
    profile: { kind: "java" }, input: { candidateOperations: [], scenario: { ticks: 1, commands: [{ command }] } },
  } as unknown as RunnerContext, project);
  assert.equal(MAX_JAVA_RCON_COMMAND_BYTES, 1446);
  const ascii = "say " + "x".repeat(MAX_JAVA_RCON_COMMAND_BYTES - 4);
  assert.equal(plan(ascii).commands[0].command, ascii);
  assert.equal(plan("/" + ascii).commands[0].command, ascii);
  assert.throws(() => plan(ascii + "x"), { code: "SCENARIO_LIMIT" });
  const multibyte = "say " + "\u00e9".repeat(721);
  assert.equal(Buffer.byteLength(multibyte), MAX_JAVA_RCON_COMMAND_BYTES);
  assert.equal(plan(multibyte).commands[0].command, multibyte);
  assert.throws(() => plan(multibyte + "\u00e9"), { code: "SCENARIO_LIMIT" });
});
