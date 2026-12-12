import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("real MCP stdio preserves strict schemas instead of silently stripping unknown arguments", { timeout: 30000 }, async () => {
  const client = new Client({ name: "runtime-strict-regression", version: "1" });
  const code = `import { startMcp } from './apps/server/src/mcp.ts'; await startMcp(async () => ({ project: { id: 'test-project', name: 'Valid', version: '1.26.60.6', blocks: [], entities: [] }, result: {} }), 0);`;
  const transport = new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", "--input-type=module", "-e", code], cwd: resolve("."), stderr: "pipe" });
  try {
    await client.connect(transport);
    const list = await client.listTools();
    assert.equal(list.tools.length, 58);
    const create = list.tools.find(tool => tool.name === "project_create")!;
    assert.equal(create.inputSchema.additionalProperties, false);
    const invalid = await client.callTool({ name: "project_create", arguments: { name: "bad", invented: true } });
    assert.equal(invalid.isError, true);
    const valid = await client.callTool({ name: "project_create", arguments: { name: "Valid" } });
    assert.notEqual(valid.isError, true);
    assert.equal((valid.structuredContent as any).result.projectId, "test-project");
  } finally { await client.close(); await transport.close(); }
});
