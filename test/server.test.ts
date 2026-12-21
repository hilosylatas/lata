import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("server completes the MCP handshake over stdio", async () => {
  const client = new Client({ name: "lata-test", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["src/server.ts"],
      stderr: "ignore",
    }),
  );
  try {
    assert.equal(client.getServerVersion()?.name, "lata");
  } finally {
    await client.close();
  }
});
