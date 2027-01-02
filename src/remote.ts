// Serves the read tools, allow_sender, and the send tools if the user turned them
// on, to hilo, which passes on requests from the internet.
// hilo starts this and holds the other end of stdin and stdout, so no other
// program can connect.
//
// The process that sends these requests is exposed to strangers. Someone who
// broke into it could send anything, so every limit is enforced here.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type {
  CallToolResult,
  JSONRPCMessage,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ACCESS_IS_OFF, HOW_TO_RESUME, RemoteAccess } from "./access.ts";
import { CertificateAlert } from "./certificate-alert.ts";
import { loadConfig } from "./config.ts";
import { createContext } from "./context.ts";
import { showDialog } from "./dialog.ts";
import { LataError } from "./errors.ts";
import { finisher } from "./finish.ts";
import { takeAnswer, tellProgress } from "./phone/answer.ts";
import { StoppedSends } from "./phone/stopped.ts";
import { createSends } from "./send/create.ts";
import { sendWithMessages } from "./send/messages-app.ts";
import type { SendStatus } from "./send/service.ts";
import { SendWorker } from "./send/worker.ts";
import {
  READ_INPUTS,
  type ReadResult,
  registerReadTools,
} from "./tools/read-tools.ts";
import { registerSendTools, SEND_INPUTS } from "./tools/send-tools.ts";
import { registerAllowSender, SENDER_INPUTS } from "./tools/sender-tools.ts";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
/** The user needs one each time they open the page. */
const LOOKUPS_PER_MINUTE = 20;
/** The user needs one for each batch, and one to pair a phone. */
const ANSWERS_PER_MINUTE = 10;
/** The app asks every 4 seconds while it shows how sending goes. */
const PROGRESS_PER_MINUTE = 30;
/** hilo sends one after a check, which it makes every few hours. */
const ALERTS_PER_MINUTE = 5;
/** An answer is a few keys and signatures. */
const MAX_ANSWER_LENGTH = 16 * 1024;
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

const access = new RemoteAccess(config.accessPath, config.remoteHost);

/** What an agent should know about a call that did nothing. */
function adviceFor(tool: unknown): string {
  const isIn = (inputs: object) =>
    typeof tool === "string" && Object.hasOwn(inputs, tool);
  if (isIn(SENDER_INPUTS)) return "The user was not asked by this call.";
  if (isIn(SEND_INPUTS)) {
    return "Nothing was sent or cancelled by this call. To repeat a send, use the same request_id.";
  }
  return "Use the same cursor then. No messages were skipped.";
}

/** As below, for calls while access is off. */
let isOffLogged = false;

/** Returns the reason to refuse a call if access is off. */
function checkAccess(tool: unknown): string | null {
  if (access.isOn()) {
    isOffLogged = false;
    return null;
  }
  if (!isOffLogged) log("remote access is off; refusing calls");
  isOffLogged = true;
  return `${ACCESS_IS_OFF} ${adviceFor(tool)}`;
}

/** When each call in the last hour was made. */
let calls: number[] = [];
/** Logged once until a call is accepted, or refusals could fill the disk. */
let refusing = false;
/** hilo waits for lata to stop, but macOS doesn't wait long for hilo. */
const FINISH_MS = 5000;

/** Counts a call, or returns the reason to refuse it. */
function countCall(tool: unknown): string | null {
  const now = performance.now();
  calls = calls.filter((time) => now - time < HOUR_MS);
  const [first] = calls;
  if (first !== undefined && calls.length >= config.remoteCallsPerHour) {
    const minutes = Math.ceil((first + HOUR_MS - now) / 60_000);
    if (!refusing) log("too many calls; refusing more for now");
    refusing = true;
    return `Too many calls. Try again in ${minutes} minutes. ${adviceFor(tool)}`;
  }
  refusing = false;
  calls.push(now);
  return null;
}

/**
 * A request that isn't an agent's call. Strangers can cause most of them. Each
 * kind has a limit of its own, or they could use up the agents' calls, or keep
 * the user's answer from arriving.
 */
class OtherMethod {
  readonly name: string;
  /** For most, tells the page to try again soon, not that the batch is gone. */
  readonly tryAgain: Record<string, unknown>;
  readonly #perMinute: number;
  /** When each one in the last minute arrived. */
  #recent: number[] = [];
  /** How they went since the last line in the log about them. */
  readonly #outcomes = new Map<string, number>();
  #loggedAt = -Infinity;

  constructor(
    name: string,
    perMinute: number,
    tryAgain: Record<string, unknown>,
  ) {
    this.name = name;
    this.#perMinute = perMinute;
    this.tryAgain = tryAgain;
  }

  /** Writes at most one line a minute. */
  log(outcome: string): void {
    const outcomes = this.#outcomes;
    outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
    const now = performance.now();
    if (now - this.#loggedAt < MINUTE_MS) return;
    const counts = [...outcomes].map(([name, count]) => `${count} ${name}`);
    log(`${this.name}: ${counts.join(", ")}`);
    outcomes.clear();
    this.#loggedAt = now;
  }

  /** Counts one, or refuses it. */
  count(): boolean {
    const now = performance.now();
    this.#recent = this.#recent.filter((time) => now - time < MINUTE_MS);
    if (this.#recent.length >= this.#perMinute) {
      this.log("refused");
      return false;
    }
    this.#recent.push(now);
    return true;
  }
}

const lookups = new OtherMethod("approval/get", LOOKUPS_PER_MINUTE, {
  sealed: null,
  try_again: true,
});
const answers = new OtherMethod("approval/answer", ANSWERS_PER_MINUTE, {
  result: "try_again",
});
/** Apart from answers, because the app asks all the time. */
const progress = new OtherMethod("approval/progress", PROGRESS_PER_MINUTE, {
  result: "try_again",
});
const alerts = new OtherMethod("certificates/alert", ALERTS_PER_MINUTE, {
  alerted: false,
});

const inputs = new Map<unknown, z.ZodType>(
  Object.entries({
    ...READ_INPUTS,
    ...SENDER_INPUTS,
    ...(config.sendEnabled ? SEND_INPUTS : {}),
  }).map(([name, shape]) => [name, z.object(shape)]),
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

const { outbox, phones, recipients, service, senderRequests } = createSends(
  config,
  context,
  { isRemote: true, check: () => access.check() },
);

/** Runs a call that asks the user, or sends. `describe` is for the log. */
async function act<T>(
  tool: string,
  run: () => T | Promise<T>,
  describe: (result: T) => string,
  problem: string,
): Promise<CallToolResult> {
  try {
    const result = await run();
    log(`${tool}: ${describe(result)}`);
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (error) {
    let message = `${problem} See the log on the Mac.`;
    if (error instanceof LataError) {
      message = error.message;
      // Not the message, which can name another send or a sender.
      log(`${tool}: refused`);
    } else {
      const { name, code } = error as NodeJS.ErrnoException;
      log(`${tool}: unexpected error (${name}, ${code ?? "no code"})`);
    }
    return { isError: true, content: [{ type: "text", text: message }] };
  }
}

// Without `ask`, for the same reason as for sends below.
registerAllowSender(server, senderRequests, {
  texts: context.texts,
  respond: (tool, run) =>
    act(
      tool,
      run,
      ({ state, approval_push }) =>
        approval_push ? `${state}, notification ${approval_push}` : state,
      "Internal error while asking.",
    ),
});

/** Says how a send is going, without its id or who it is for. */
function describeSend({ state, reason, approval_push, counts }: SendStatus) {
  const each = Object.entries(counts).map(
    ([name, count]) => `${count} ${name}`,
  );
  const why = reason ? ` (${reason})` : "";
  const push = approval_push ? `, notification ${approval_push}` : "";
  return `${state}${why}, ${each.join(", ")}${push}`;
}

function logCancelled(what: string, count: number): void {
  if (count > 0) log(`${what} is off, so ${count} texts were cancelled`);
}
const cancelOld = () => {
  const count = access.cancelOld((keep) => outbox.cancelRemote(keep));
  if (access.isOn()) {
    if (count > 0)
      log(`remote access was off, so ${count} texts were cancelled`);
  } else logCancelled("remote access", count);
};

if (!access.isOn()) {
  log(
    config.remoteHost === null
      ? "remote access is off, because this hilo doesn't say which hostname it serves. Update hilo."
      : `remote access is off for ${config.remoteHost}. ${HOW_TO_RESUME}`,
  );
}
// Otherwise a client on the Mac could still send what is left.
try {
  cancelOld();
  if (!config.sendEnabled) logCancelled("sending", outbox.cancelRemoteTexts());
} catch (error) {
  log(`could not cancel what is left to send (${(error as Error).name})`);
}

let worker: SendWorker | null = null;
if (config.sendEnabled) {
  registerSendTools(server, service, {
    texts: context.texts,
    isRemote: true,
    // An answer would come back through hilo, which can't be trusted with it.
    // So the user is asked only on their phone, or approves on the Mac.
    ask: async () => null,
    respond: (tool, run) =>
      act(
        tool,
        run as () => Promise<SendStatus>,
        describeSend,
        "Internal error while sending.",
      ),
  });
  if (config.isOwnChatDb) {
    worker = new SendWorker({
      outbox,
      chatDb: context.chatDb,
      send: sendWithMessages,
      config,
      log,
      isMain: true,
      access: () => access.id(),
      prepare: cancelOld,
    });
    worker.start(process.stdin);
  } else {
    // Another database can't show what was sent. This also means that tests
    // can never text anyone.
    log("not sending, because LATA_CHAT_DB is another database");
  }
}

// The page where the user checks what is waiting for approval gets it through
// hilo, encrypted. This isn't a tool, and hilo offers agents only tools.
const pairedPhone = () => phones.paired()?.credential.id ?? null;
const approvalId = z.string().regex(/^[\w-]{43}$/);
server.server.setRequestHandler(
  z.object({
    method: z.literal("approval/get"),
    params: z.object({ id: approvalId }),
  }),
  ({ params }) => {
    try {
      const sealed = outbox.sealed(params.id, pairedPhone);
      lookups.log(sealed ? "found" : "not found");
      return { sealed: sealed && Buffer.from(sealed).toString("base64") };
    } catch (error) {
      lookups.log(`failed (${(error as Error).name})`);
      return lookups.tryAgain;
    }
  },
);

// What the user chose in the app on their phone. This process can approve a
// send, or allow a sender or recipient, but only with the signature of the user's
// passkey.
server.server.setRequestHandler(
  z.object({
    method: z.literal("approval/answer"),
    params: z.object({
      id: approvalId,
      answer: z.string().max(MAX_ANSWER_LENGTH),
    }),
  }),
  ({ params }) => {
    try {
      const { senders } = context;
      const sources = { outbox, phones, senders, recipients };
      let isDisconnect = false;
      const answer = takeAnswer(
        sources,
        params.id,
        params.answer,
        () => {
          isDisconnect = true;
        },
        // A cloud agent's request may still be on the phone. If sending is off,
        // no worker has cancelled it.
        cancelOld,
      );
      // Always a line of its own, because it is why the phone isn't asked any
      // more. It can happen only once for each time a phone is connected.
      if (isDisconnect) log("the phone disconnected itself");
      else answers.log(answer.result);
      return { ...answer };
    } catch (error) {
      answers.log(`failed (${(error as Error).name})`);
      return answers.tryAgain;
    }
  },
);

const stopped = new StoppedSends();
server.server.setRequestHandler(
  z.object({
    method: z.literal("approval/progress"),
    params: z.object({
      id: approvalId,
      question: z.string().max(MAX_ANSWER_LENGTH),
    }),
  }),
  ({ params }) => {
    try {
      const sources = { outbox, phones, chatDb: context.chatDb, stopped };
      const reply = tellProgress(sources, params.id, params.question);
      progress.log(reply.result);
      return { ...reply };
    } catch (error) {
      progress.log(`failed (${(error as Error).name})`);
      return progress.tryAgain;
    }
  },
);

// hilo found a certificate that this Mac didn't request. It says nothing else, so
// that it can't choose what the user reads.
const certificateAlert = new CertificateAlert({
  access,
  cancelRemote: () => outbox.cancelRemote(),
  // So that tests can never open one.
  show: config.isOwnChatDb ? showDialog : null,
  texts: context.texts,
  log,
});
certificateAlert
  .reopen()
  .catch(() => log("could not show the last alert again"));
server.server.setRequestHandler(
  z.object({ method: z.literal("certificates/alert") }),
  async () => {
    try {
      const outcome = await certificateAlert.alert();
      alerts.log(outcome);
      return { alerted: outcome === "shown" || outcome === "already open" };
    } catch (error) {
      alerts.log(`failed (${(error as Error).name})`);
      return alerts.tryAgain;
    }
  },
);

// Lets the worker finish the text that it is sending, if that is quick. The next
// lata finds out what became of it, but can't tell if Messages never got it.
const finish = finisher(() => worker?.stop(), FINISH_MS);
server.server.onclose = () => {
  log("closed, because of unreadable input.");
  finish(1);
};
// hilo has stopped, or is stopping lata. More than one of these can happen, and
// each can repeat.
process.stdin.on("end", () => finish());
process.stdout.on("error", () => finish());
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => finish());
}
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
  for (const method of [lookups, answers, progress, alerts]) {
    if (message.method !== method.name || !("id" in message)) continue;
    if (method.count()) continue;
    const { id } = message;
    void transport.send({ jsonrpc: "2.0", id, result: method.tryAgain });
    return;
  }
  if (message.method !== "tools/call" || !("id" in message)) {
    receive?.(message);
    return;
  }
  const tool = message.params?.name;
  const refusal = checkAccess(tool) ?? countCall(tool);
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
