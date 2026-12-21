import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

// stdout carries the MCP protocol, so all logging must go to stderr.
const server = new McpServer({ name: "lata", version: "0.1.0" });

await server.connect(new StdioServerTransport());
console.error("lata: ready on stdio");
