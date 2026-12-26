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
import { Outbox } from "./send/outbox.ts";
import {
  READ_INPUTS,
  type ReadResult,
  registerReadTools,
} from "./tools/read-tools.ts";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
/** The user needs one each time they open the page. */
const LOOKUPS_PER_MINUTE = 20;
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

/** Tells the page to try again soon, not that the batch is gone. */
const TRY_AGAIN = { sealed: null, try_again: true };

/** When each lookup of an approval in the last minute was made. */
let lookups: number[] = [];
/** How lookups went since the last line in the log about them. */
let outcomes = new Map<string, number>();
let loggedAt = -Infinity;

/** Strangers can cause lookups, so they get at most one line a minute. */
function logLookup(outcome: string): void {
  outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
  const now = performance.now();
  if (now - loggedAt < MINUTE_MS) return;
  const counts = [...outcomes].map(([name, count]) => `${count} ${name}`);
  log(`approval/get: ${counts.join(", ")}`);
  outcomes = new Map();
  loggedAt = now;
}

/**
 * Counts a lookup, or refuses it. They have a limit of their own, or strangers
 * could use up the agents' calls.
 */
function countLookup(): boolean {
  const now = performance.now();
  lookups = lookups.filter((time) => now - time < MINUTE_MS);
  if (lookups.length >= LOOKUPS_PER_MINUTE) {
    logLookup("refused");
    return false;
  }
  lookups.push(now);
  return true;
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

// The page where the user checks what is waiting for approval gets it through
// hilo, encrypted. This isn't a tool, and hilo offers agents only tools.
const outbox = new Outbox(config.outboxPath);
server.server.setRequestHandler(
  z.object({
    method: z.literal("approval/get"),
    params: z.object({ id: z.string().regex(/^[\w-]{43}$/) }),
  }),
  ({ params }) => {
    try {
      const sealed = outbox.sealed(params.id);
      logLookup(sealed ? "found" : "not found");
      return { sealed: sealed && Buffer.from(sealed).toString("base64") };
    } catch (error) {
      logLookup(`failed (${(error as Error).name})`);
      return TRY_AGAIN;
    }
  },
);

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
  if (message.method === "approval/get" && "id" in message && !countLookup()) {
    void transport.send({ jsonrpc: "2.0", id: message.id, result: TRY_AGAIN });
    return;
  }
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
