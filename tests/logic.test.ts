import test from "node:test";
import assert from "node:assert/strict";
import { dryRun } from "../apps/server/src/dry-run.js";
import {
  requiresEntityPermission,
  commandUsesEntities,
} from "../apps/server/src/store.js";
import { catalog } from "../apps/server/src/catalog.js";
import { tag } from "../apps/server/src/world.js";
import type { Project } from "../apps/server/src/types.js";

const projectId = "00000000-0000-4000-8000-000000000000";
const schema = (name: string) =>
  catalog.find((tool) => tool.name === name)!.schema;

test("58 tools expose bounded schemas and prompt-only entity policy", () => {
  assert.equal(catalog.length, 58);
  assert.equal(new Set(catalog.map((tool) => tool.name)).size, 58);
  assert(!catalog.some((tool) => /authoriz/.test(tool.name)));
  assert(
    !schema("block_set").safeParse({
      projectId,
      pos: [0, 0, 0],
      block: { name: "minecraft:stone" },
      entityAuthorized: true,
    }).success
  );
  assert(catalog.find((tool) => tool.name === "dry_run_cancel")!.destructive);
});

test("Zod 4 records preserve required typed NBT values and bounded scalar states", () => {
  const base = {
    projectId,
    pos: [0, 0, 0],
    block: { name: "minecraft:stone" },
  };
  assert(
    schema("block_set").safeParse({
      ...base,
      block: {
        ...base.block,
        states: { direction: 2, powered: true, name: "east" },
        nbt: { CustomName: tag("string", "saved") },
      },
    }).success
  );
  for (const value of [
    { type: "string" },
    { type: "invented", value: "bad" },
    { type: "string", value: "ok", extra: true },
  ]) {
    assert(
      !schema("block_set").safeParse({
        ...base,
        block: { ...base.block, nbt: { CustomName: value } },
      }).success
    );
  }
  assert(
    !schema("block_set").safeParse({
      ...base,
      block: { ...base.block, states: { nested: { bad: true } } },
    }).success
  );
});

test("integer blocks and real entity positions share Rust coordinate bounds", () => {
  for (const pos of [
    [-30_000_000, -2048, 30_000_000],
    [30_000_000, 2047, -30_000_000],
  ]) {
    assert(
      schema("block_set").safeParse({
        projectId,
        pos,
        block: { name: "minecraft:stone" },
      }).success
    );
    assert(
      schema("entity_add").safeParse({
        projectId,
        entity: { id: "bounded", identifier: "minecraft:pig", pos },
      }).success
    );
  }
  assert(
    schema("entity_add").safeParse({
      projectId,
      entity: {
        id: "fraction",
        identifier: "minecraft:pig",
        pos: [0.5, 64.25, -0.5],
      },
    }).success
  );
  for (const pos of [
    [0, -2049, 0],
    [0, 2048, 0],
    [30_000_001, 0, 0],
    [0, 0, -30_000_001],
    [0, Infinity, 0],
  ]) {
    assert(
      !schema("block_set").safeParse({
        projectId,
        pos,
        block: { name: "minecraft:stone" },
      }).success
    );
    assert(
      !schema("entity_add").safeParse({
        projectId,
        entity: { id: "outside", identifier: "minecraft:pig", pos },
      }).success
    );
    assert(
      !schema("entity_update").safeParse({ projectId, id: "outside", pos })
        .success
    );
  }
});

test("public dry-run schema defaults to synchronous real-runtime jobs and bounds paging", () => {
  const args = schema("dry_run").parse({ projectId });
  assert.equal(args.wait, true);
  assert.equal(args.includeEntities, false);
  assert(
    schema("dry_run").safeParse({
      projectId,
      wait: false,
      profileId: "installed-runtime",
      observe: [[0, 64, 0]],
      commands: [{ tick: 0, command: "say contract" }],
    }).success
  );
  for (const extra of [
    { ticks: 1201 },
    { commands: [{ command: "stop\nsay unsafe" }] },
    { observe: Array.from({ length: 65 }, () => [0, 0, 0]) },
    { timeoutMs: 300001 },
  ])
    assert(!schema("dry_run").safeParse({ projectId, ...extra }).success);
  assert(
    !schema("dry_run_inspect").safeParse({
      projectId,
      runId: projectId,
      limit: 101,
    }).success
  );
});

test("dryRun without a managed backend rejects instead of fabricating redstone or command behavior", async () => {
  const project: Project = {
    id: projectId,
    name: "No runtime",
    version: "1.26.60.6",
    createdAt: "",
    updatedAt: "",
    blocks: [],
    entities: [],
    metadata: {},
  };
  await assert.rejects(dryRun(project, { ticks: 1, inputs: [] }), {
    code: "RUNTIME_NOT_CONFIGURED",
  });
});

test("entity warnings recognize raw commands and nested typed NBT", () => {
  assert(commandUsesEntities("execute as @e run say hello"));
  assert(commandUsesEntities("/summon pig ~ ~ ~"));
  assert(commandUsesEntities("tp Steve 0 0 0"));
  assert(!commandUsesEntities("setblock 0 0 0 stone"));
  assert(requiresEntityPermission({ nested: { Occupants: tag("list", []) } }));
  assert(
    requiresEntityPermission({
      nbt: { Command: tag("string", "summon minecraft:pig") },
    })
  );
});
