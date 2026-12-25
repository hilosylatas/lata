// Serves the read tools to hilo, which passes on requests from the internet.
// hilo starts this and holds the other end of stdin and stdout, so no other
// program can connect.
//
// The process that sends these requests is exposed to strangers. Someone who
// broke into it could send anything, so every limit is enforced here.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { loadConfig } from "./config.ts";
import { createContext } from "./context.ts";
import { LataError } from "./errors.ts";
import {
  READ_INPUTS,
  type ReadResult,
  registerReadTools,
} from "./tools/read-tools.ts";

const HOUR_MS = 60 * 60 * 1000;
/** Far more than any real request needs. */
const MAX_INPUT_BYTES = 256 * 1024;

// stdout carries the protocol. Never log message content, names, numbers or
// chat ids, or the text of unexpected errors, which could hold them.
const log = (text: string) =>
  console.error(`${new Date().toISOString()} lata: ${text}`);

function fail(text: string): never {
  log(text);
  process.exit(1);
}

function load() {
  try {
    return loadConfig();
  } catch (error) {
    return fail(error instanceof Error ? error.message : "invalid settings");
  }
}

const config = load();
// Locally an empty list means every chat. These messages leave the Mac, so
// here that has to be asked for.
if (config.allowChats.length === 0 && !config.allowAllChats) {
  fail("list the chats to share in LATA_ALLOW_CHATS, or set it to all.");
}

/** When each call in the last hour was made. */
let calls: number[] = [];
/** Logged once until a call is accepted, or refusals could fill the disk. */
let refusing = false;

/** Counts a call, or returns the reason to refuse it. */
function countCall(): string | null {
  const now = performance.now();
  calls = calls.filter((time) => now - time < HOUR_MS);
  const [first] = calls;
  if (first !== undefined && calls.length >= config.remoteCallsPerHour) {
    const minutes = Math.ceil((first + HOUR_MS - now) / 60_000);
    if (!refusing) log("too many calls; refusing more for now");
    refusing = true;
    return `Too many calls. Try again in ${minutes} minutes with the same cursor. No messages were skipped.`;
  }
  refusing = false;
  calls.push(now);
  return null;
}

const inputs = new Map<unknown, z.ZodType>(
  Object.entries(READ_INPUTS).map(([name, shape]) => [name, z.object(shape)]),
);

const context = createContext({ ...config, showUnknownSenders: false });
const server = new McpServer({ name: "lata", version: "0.1.0" });

registerReadTools(server, context, {
  historyDays: config.remoteHistoryDays,
  canManage: false,
  respond: async (tool: string, run: () => ReadResult) => {
    try {
      const result = run();
      const withheld = result.withheld.reduce((sum, w) => sum + w.count, 0);
      log(
        `${tool}: ${result.messages.length} messages, ${withheld} withheld, ${result.omitted} omitted`,
      );
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      let message = "Internal error reading messages. See the log on the Mac.";
      if (error instanceof LataError) {
        message = error.message;
        log(`${tool}: ${message}`);
      } else {
        const { name, code } = error as NodeJS.ErrnoException;
        log(`${tool}: unexpected error (${name}, ${code ?? "no code"})`);
      }
      return { isError: true, content: [{ type: "text", text: message }] };
    }
  },
});

server.server.onclose = () => fail("closed, because of unreadable input.");
// hilo has stopped.
process.stdin.once("end", () => process.exit());
process.stdout.once("error", () => process.exit());
const transport = new StdioServerTransport(process.stdin, process.stdout, {
  maxBufferSize: MAX_INPUT_BYTES,
});
await server.connect(transport);

// The library refuses unknown tools and bad arguments by itself, without
// telling the tools. Someone probing should still be counted and logged, so
// every call passes through here first.
const receive = transport.onmessage;
transport.onmessage = (message: JSONRPCMessage) => {
  if (!("method" in message)) return;
  // Otherwise a call could be cancelled before it is logged.
  if (message.method === "notifications/cancelled") return;
  if (message.method !== "tools/call" || !("id" in message)) {
    receive?.(message);
    return;
  }
  const refusal = countCall();
  if (refusal !== null) {
    const content = [{ type: "text", text: refusal }];
    const result = { isError: true, content };
    void transport.send({ jsonrpc: "2.0", id: message.id, result });
    return;
  }
  const { name, arguments: args = {} } = message.params ?? {};
  if (!inputs.get(name)?.safeParse(args).success) {
    log("refused a call with an unknown tool or invalid arguments");
  }
  // Only what the tools use, so that nothing else can change how a call runs.
  receive?.({ ...message, params: { name, arguments: args } });
};
log("ready for hilo");
