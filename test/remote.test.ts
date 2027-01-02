import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { RemoteAccess } from "../src/access.ts";
import { loadConfig } from "../src/config.ts";
import { encodeChatId, encodeCursor } from "../src/cursor.ts";
import { hasMessageSince } from "../src/db/queries.ts";
import { msToAppleTime } from "../src/decode/timestamp.ts";
import {
  disconnectKey,
  newPairing,
  pairingLink,
} from "../src/phone/pairing.ts";
import { PhoneStore } from "../src/phone/store.ts";
import { seal } from "../src/send/approval.ts";
import { Outbox } from "../src/send/outbox.ts";
import type { ConversationResult } from "../src/tools/get-conversation.ts";
import type { ListMessagesResult } from "../src/tools/list-messages-since.ts";
import { cancel, pairedPhone } from "./fake-phone.ts";
import { Fixture } from "./fixtures/build-db.ts";

// These tests run the real remote server against a synthetic database.

const ANA = "+15550100001";
const BEN = "+15550100002";
const STRANGER = "+15550100009";
const chatId = (handle: string) => encodeChatId(`any;-;${handle}`);
const daysAgo = (days: number) =>
  new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

function setUp(t: TestContext) {
  const fixture = new Fixture();
  t.after(() => fixture.cleanup());
  const [ana, ben, stranger] = [ANA, BEN, STRANGER].map((id) => {
    const handle = fixture.handle(id);
    return {
      sender: handle,
      chat: fixture.chat({ identifier: id, members: [handle] }),
    };
  }) as [Person, Person, Person];
  fixture.contacts("A", [
    { first: "Ana", last: "Example", phones: [ANA] },
    { first: "Ben", last: "Example", phones: [BEN] },
  ]);
  return { fixture, ana, ben, stranger };
}
type Person = { sender: number; chat: number };

async function start(t: TestContext, env: Record<string, string> = {}) {
  const people = setUp(t);
  const client = new Client({ name: "lata-test", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["src/remote.ts"],
    env: { ...people.fixture.env, LATA_ALLOW_CHATS: "all", ...env },
    stderr: "pipe",
  });
  let log = "";
  transport.stderr?.on("data", (chunk) => {
    log += chunk;
  });
  t.after(() => client.close());
  await client.connect(transport);
  const raw = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const [content] = result.content as { text: string }[];
    return { isError: result.isError === true, text: content?.text ?? "" };
  };
  const call = async <T>(name: string, args: Record<string, unknown>) => {
    const { isError, text } = await raw(name, args);
    assert.ok(!isError, text);
    return JSON.parse(text) as T;
  };
  return {
    ...people,
    client,
    raw,
    log: () => log,
    list: (args = {}) => call<ListMessagesResult>("list_messages_since", args),
    history: (args: Record<string, unknown>) =>
      call<ConversationResult>("get_conversation", args),
  };
}

const texts = ({ messages }: { messages: { text: string | null }[] }) =>
  messages.map(({ text }) => text);

test("without sending, offers only to read and to ask about a sender", async (t) => {
  const { client, raw } = await start(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), [
    "allow_sender",
    "get_conversation",
    "list_messages_since",
  ]);
  assert.doesNotMatch(JSON.stringify(tools), /add_filter|send_message/);
  for (const name of [
    "add_filter",
    "list_allowed_senders",
    "remove_allowed_sender",
    "remove_filter",
  ]) {
    const { isError, text } = await raw(name, { sender: STRANGER });
    assert.ok(isError);
    assert.match(text, /not found/i);
  }
});

test("polls new messages once, and withholds unknown senders regardless", async (t) => {
  const { fixture, ana, stranger, list, history } = await start(t, {
    LATA_UNKNOWN_SENDERS: "show",
  });
  const { next_cursor: cursor } = await list();
  fixture.message({ text: "hello", ...ana });
  fixture.message({ text: "MARKER-stranger", ...stranger });
  const page = await list({ cursor });
  assert.deepEqual(texts(page), ["hello"]);
  assert.equal(page.withheld[0]?.handle, STRANGER);
  assert.ok(!JSON.stringify(page).includes("MARKER"));
  assert.deepEqual((await list({ cursor: page.next_cursor })).messages, []);
  const other = await history({ chat: chatId(STRANGER) });
  assert.deepEqual(other.messages, []);
  assert.equal(other.withheld[0]?.count, 1);
});

test("a forged cursor can't reach past the history limit", async (t) => {
  const { fixture, ana, list, history } = await start(t);
  fixture.message({ text: "MARKER-old", ...ana, at: daysAgo(8) });
  fixture.message({ text: "older edge", ...ana, at: daysAgo(6) });
  fixture.message({ text: "new", ...ana });

  const page = await list({ cursor: encodeCursor(0) });
  assert.deepEqual(texts(page), ["older edge", "new"]);
  assert.equal(page.omitted_as_old, 1);

  const chat = chatId(ANA);
  const all = await history({ chat });
  assert.deepEqual(texts(all), ["older edge", "new"]);
  assert.equal(all.previous_cursor, null);

  // Paging stops at the limit too.
  const latest = await history({ chat, limit: 1 });
  assert.deepEqual(texts(latest), ["new"]);
  const before = latest.previous_cursor;
  const rest = await history({ chat, limit: 1, before });
  assert.deepEqual(texts(rest), ["older edge"]);
  assert.equal(rest.previous_cursor, null);
});

test("a message whose chat date is wrong still can't be too old", async (t) => {
  const { fixture, ana, history } = await start(t);
  const id = fixture.message({
    text: "MARKER-old",
    sender: ana.sender,
    chat: null,
    at: daysAgo(30),
  });
  fixture.link(ana.chat, id);
  fixture.message({ text: "new", ...ana });
  const result = await history({ chat: chatId(ANA) });
  assert.deepEqual(texts(result), ["new"]);
});

test("a recent message whose chat date is old or missing is still shown", async (t) => {
  const { fixture, ana, history } = await start(t);
  const at = (days: number) => msToAppleTime(Date.parse(daysAgo(days)));
  for (const [text, chatDate] of [
    ["missing", 0n],
    ["wrong", at(30)],
  ] as const) {
    const id = fixture.message({ text, sender: ana.sender, chat: null });
    fixture.link(ana.chat, id, chatDate);
  }
  fixture.message({ text: "MARKER-old", ...ana, at: daysAgo(20) });
  fixture.message({ text: "new", ...ana });
  const chat = chatId(ANA);
  const all = await history({ chat });
  assert.deepEqual(texts(all), ["missing", "wrong", "new"]);
  assert.equal(all.previous_cursor, null);

  const seen: (string | null)[] = [];
  let before: string | null | undefined;
  while (before !== null) {
    const page = await history({ chat, limit: 1, before });
    seen.push(...texts(page));
    before = page.previous_cursor;
  }
  assert.deepEqual(seen, ["new", "wrong", "missing"]);
});

test("the longest history limit works in both tools", async (t) => {
  const { fixture, ana, list, history } = await start(t, {
    LATA_REMOTE_HISTORY_DAYS: "36500",
  });
  fixture.message({ text: "old", ...ana, at: "2002-01-01T00:00:00Z" });
  assert.deepEqual(texts(await list({ cursor: encodeCursor(0) })), ["old"]);
  assert.deepEqual(texts(await history({ chat: chatId(ANA) })), ["old"]);
});

test("looking for a quiet chat doesn't go through its messages", (t) => {
  const { fixture } = setUp(t);
  fixture.db.exec("CREATE INDEX message_idx_date ON message(date)");
  let sql = "";
  const db = {
    prepare: (text: string) => {
      sql = text;
      return fixture.db.prepare(text);
    },
  } as unknown as DatabaseSync;
  hasMessageSince(db, 1, 0n);
  const plan = fixture.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(1, 0n);
  assert.match(String(plan[0]?.detail), /SEARCH m USING .*message_idx_date/);
  assert.match(
    String(plan[1]?.detail),
    /SEARCH j .*chat_id=\? AND message_id=\?/,
  );
});

test("a guessed chat looks the same whether it is quiet, denied or missing", async (t) => {
  const { fixture, ana, ben, raw } = await start(t, { LATA_DENY_CHATS: BEN });
  fixture.message({ text: "MARKER-old", ...ana, at: daysAgo(8) });
  fixture.message({ text: "MARKER-denied", ...ben });
  const answers = await Promise.all(
    [ANA, BEN, "+15550100077"].map((handle) =>
      raw("get_conversation", { chat: chatId(handle) }),
    ),
  );
  for (const answer of answers) {
    assert.ok(answer.isError);
    assert.deepEqual(answer, answers[0]);
  }
});

test("only listed chats are shared, and one must be listed", async (t) => {
  const { fixture, ana, ben, list } = await start(t, { LATA_ALLOW_CHATS: ANA });
  fixture.message({ text: "listed", ...ana });
  fixture.message({ text: "not listed", ...ben });
  assert.deepEqual(texts(await list({ cursor: encodeCursor(0) })), ["listed"]);

  for (const [env, message] of [
    [{}, /LATA_ALLOW_CHATS/],
    [
      { LATA_ALLOW_CHATS: "all", LATA_REMOTE_HISTORY_DAYS: "0" },
      /LATA_REMOTE_HISTORY_DAYS/,
    ],
    [
      { LATA_ALLOW_CHATS: "all", LATA_REMOTE_HISTORY_DAYS: "999999" },
      /LATA_REMOTE_HISTORY_DAYS must be a whole number from 1 to 36500/,
    ],
    [
      { LATA_ALLOW_CHATS: "all", LATA_REMOTE_HISTORY_DAYS: "0.33333333" },
      /LATA_REMOTE_HISTORY_DAYS/,
    ],
    [
      { LATA_ALLOW_CHATS: "all", LATA_REMOTE_CALLS_PER_HOUR: "x" },
      /LATA_REMOTE_CALLS_PER_HOUR/,
    ],
  ] as const) {
    const { status, stderr } = spawnSync(process.execPath, ["src/remote.ts"], {
      env: { ...fixture.env, ...env },
      encoding: "utf8",
    });
    assert.equal(status, 1);
    assert.match(stderr, message);
  }
});

test("limits calls, counting both tools and failures", async (t) => {
  const { raw } = await start(t, { LATA_REMOTE_CALLS_PER_HOUR: "2" });
  await raw("list_messages_since", {});
  await raw("get_conversation", { chat: "wrong" });
  const { isError, text } = await raw("list_messages_since", {});
  assert.ok(isError);
  assert.match(text, /Too many calls. Try again in 60 minutes/);
});

test("counts and logs calls that the library refuses", async (t) => {
  const { raw, log } = await start(t, { LATA_REMOTE_CALLS_PER_HOUR: "3" });
  assert.ok((await raw("MARKER-tool", {})).isError);
  assert.ok((await raw("get_conversation", { limit: "MARKER" })).isError);
  assert.ok((await raw("list_messages_since", { limit: 9999 })).isError);
  const count = (pattern: RegExp) => [...log().matchAll(pattern)].length;
  assert.equal(count(/unknown tool or invalid arguments/g), 3);
  for (let i = 0; i < 5; i++) {
    const { text } = await raw("list_messages_since", {});
    assert.match(text, /Too many calls/);
  }
  assert.equal(count(/too many calls/g), 1);
  assert.doesNotMatch(log(), /MARKER/);
});

test("logs each call without content, names or numbers", async (t) => {
  const { fixture, ana, stranger, list, raw, log } = await start(t);
  fixture.message({ text: "MARKER-text", ...ana });
  fixture.message({ text: "MARKER-stranger", ...stranger });
  await list({ cursor: encodeCursor(0) });
  await raw("get_conversation", { chat: chatId("MARKER-chat") });
  await raw("list_messages_since", { cursor: "MARKER-cursor" });
  fixture.db.exec("ALTER TABLE message RENAME TO MARKER_table");
  assert.ok((await raw("list_messages_since", {})).isError);
  assert.match(log(), /list_messages_since: 1 messages, 1 withheld, 0 omitted/);
  assert.match(log(), /get_conversation: Chat not found/);
  assert.match(log(), /list_messages_since: unexpected error/);
  assert.doesNotMatch(log(), /MARKER|Ana|5550100/);
});

test("stops on endless input, and when hilo goes away", async (t) => {
  const { fixture } = setUp(t);
  const run = () =>
    spawn(process.execPath, ["src/remote.ts"], {
      env: { ...fixture.env, LATA_ALLOW_CHATS: "all" },
      stdio: ["pipe", "ignore", "pipe"],
    });
  const flooded = run();
  flooded.stdin.on("error", () => {});
  flooded.stdin.write("x".repeat(300_000));
  assert.deepEqual(await once(flooded, "exit"), [1, null]);

  const abandoned = run();
  await once(abandoned.stderr, "data");
  abandoned.stdin.end();
  assert.deepEqual(await once(abandoned, "exit"), [0, null]);
});

const CONTENT = {
  credential: "",
  expires_at: "",
  language: "en",
  texts: [],
};

test("hands out only encrypted approvals, by exact id, and never as a tool", async (t) => {
  const { fixture, client, raw, log } = await start(t);
  const outbox = new Outbox(fixture.outboxPath);
  t.after(() => outbox.close());
  const { id } = outbox.add({
    key: "a",
    items: [
      { target: { kind: "person", handle: STRANGER }, text: "MARKER-text" },
    ],
    isFree: false,
    freePerHour: 10,
  });
  const sealed = seal(CONTENT);
  const phones = new PhoneStore(loadConfig(fixture.env).phonePath);
  const { credential } = pairedPhone(phones);
  assert.ok(
    outbox.startPush(id, credential, () => ({
      sealed,
      cancelProof: "",
      resultKey: "",
      offersAllow: false,
    })),
  );

  const answer = z.object({ sealed: z.string().nullable() }).strict();
  const get = (sealedId: string) =>
    client.request(
      { method: "approval/get", params: { id: sealedId } },
      answer,
    );
  assert.deepEqual(await get(sealed.id), {
    sealed: Buffer.from(sealed.sealed).toString("base64"),
  });
  assert.deepEqual(await get("A".repeat(43)), { sealed: null });
  for (const bad of [id, "", "%", `${sealed.id}A`]) {
    await assert.rejects(get(bad));
  }
  const tool = await raw("approval/get", { id: sealed.id });
  assert.ok(tool.isError);
  outbox.approve(id);
  assert.deepEqual(await get(sealed.id), { sealed: null });
  assert.ok(!log().includes(sealed.id));
  assert.doesNotMatch(log(), /MARKER/);
});

test("the log says that the phone disconnected itself, but hilo doesn't hear it", async (t) => {
  const { fixture, client, list, log } = await start(t);
  const phones = new PhoneStore(loadConfig(fixture.env).phonePath);
  pairedPhone(phones);
  const phone = phones.paired();
  assert.ok(phone);
  const answer = (text: string) =>
    client.request(
      { method: "approval/answer", params: { id: phone.id, answer: text } },
      z.looseObject({ result: z.string() }),
    );
  const key = disconnectKey(phone);
  // The usual line was just written, and there is only one a minute.
  assert.equal((await answer(cancel(phone.secret))).result, "refused");
  const reply = await answer(cancel(key));
  assert.deepEqual(Object.keys(reply).sort(), ["count", "proof", "result"]);
  assert.equal(reply.result, "cancelled");
  assert.equal((await answer(cancel(key))).result, "gone");
  await list();
  assert.equal(log().match(/the phone disconnected itself/g)?.length, 1);
  assert.doesNotMatch(log(), /cancelled/);
  for (const secret of [phone.id, key]) assert.ok(!log().includes(secret));
});

test("limits lookups of approvals, without using up the agents' calls", async (t) => {
  const { fixture, client, list, log } = await start(t, {
    LATA_REMOTE_CALLS_PER_HOUR: "1",
  });
  const answer = z.object({
    sealed: z.string().nullable(),
    try_again: z.boolean().optional(),
  });
  const get = (id: string) =>
    client.request({ method: "approval/get", params: { id } }, answer);
  const missing = "A".repeat(43);
  assert.deepEqual(await get(missing), { sealed: null });
  // Only reading, it doesn't wait for a lata that is changing the outbox.
  const busy = new DatabaseSync(fixture.outboxPath);
  t.after(() => busy.close());
  busy.exec("BEGIN IMMEDIATE");
  const began = performance.now();
  await get(missing);
  assert.ok(performance.now() - began < 2000);
  busy.exec("ROLLBACK");
  // Ones with a bad id count too.
  for (let i = 0; i < 18; i++) await assert.rejects(get("bad"));
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(await get(missing), { sealed: null, try_again: true });
  }
  await list();
  const lines = log().match(/approval\/get.*/g);
  assert.deepEqual(lines, ["approval/get: 1 not found"]);
});

test("an outbox that can't be read doesn't look like a missing approval", async (t) => {
  const { fixture, client, log } = await start(t);
  mkdirSync(dirname(fixture.outboxPath), { recursive: true });
  writeFileSync(fixture.outboxPath, "not a database ".repeat(100));
  const result = await client.request(
    { method: "approval/get", params: { id: "A".repeat(43) } },
    z.object({ sealed: z.null(), try_again: z.boolean().optional() }),
  );
  assert.deepEqual(result, { sealed: null, try_again: true });
  assert.match(log(), /approval\/get: 1 failed/);
});

test("agents never see a link for pairing a phone", async (t) => {
  const { fixture, ana, list, history } = await start(t);
  const { next_cursor: cursor } = await list();
  const pending = newPairing({
    page: "https://page.example.com/",
    host: "mac.example.com",
  });
  const link = pairingLink(pending);
  // The secret is enough to pair, even if the rest is cut off.
  const cut = link.slice(0, link.indexOf(pending.secret) + 43);
  for (const text of [link, `Open this: ${link} now`, cut]) {
    fixture.message({ text, ...ana, columns: { is_from_me: 1, is_sent: 1 } });
    fixture.message({ text, ...ana });
  }
  fixture.message({ text: "see page.example.com/#pair/1", ...ana });
  const page = await list({ cursor });
  const chat = await history({ chat: chatId(ANA) });
  for (const result of [page, chat]) {
    assert.ok(!JSON.stringify(result).includes(pending.secret));
    assert.deepEqual(texts(result), ["see page.example.com/#pair/1"]);
    assert.equal(result.omitted, 6);
  }
});

test("agents never see a link that an earlier version texted the user", async (t) => {
  const { fixture, ana, list, history } = await start(t);
  const { next_cursor: cursor } = await list();
  const sealed = seal(CONTENT);
  const text = `lata: an agent wants to send 2 texts. Reply 123456 to approve, or c to cancel.\nhttps://page.example.com/#1/mac.example.com/${sealed.id}/${sealed.key}`;
  // Messages stores what the user sends to themselves twice.
  const sent = fixture.message({
    text,
    ...ana,
    columns: { is_from_me: 1, is_sent: 1 },
  });
  fixture.message({ text, ...ana });
  fixture.message({ text: "after", ...ana });
  fixture.reaction({ ...ana, to: sent });
  const page = await list({ cursor });
  const chat = await history({ chat: chatId(ANA) });
  for (const result of [page, chat]) {
    assert.ok(!JSON.stringify(result).includes(sealed.key));
    assert.ok(!JSON.stringify(result).includes(sealed.id));
    assert.deepEqual(texts(result), ["after", null]);
    assert.equal(result.messages[1]?.reaction?.to_text, null);
    assert.equal(result.omitted, 2);
  }
});

type Status = {
  send_id: string;
  state: string;
  reason?: string;
  help?: string;
  counts: object;
};
const SENDING = { LATA_SEND: "on" };

test("with sending on, a reply goes ahead and a new conversation waits", async (t) => {
  const { fixture, ana, client, raw, log } = await start(t, SENDING);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), [
    "allow_sender",
    "cancel_send",
    "get_conversation",
    "get_send_status",
    "list_messages_since",
    "reply",
    "send_batch",
    "send_message",
  ]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const { isError, text } = await raw(name, args);
    assert.ok(!isError, text);
    return JSON.parse(text) as Status;
  };
  fixture.message({ text: "hi", ...ana });
  // It stays queued, because a server with a test database never sends.
  const reply = await call("reply", {
    chat_id: chatId(ANA),
    text: "MARKER-reply",
    request_id: "MARKER-1",
  });
  assert.equal(reply.state, "queued");

  const batch = {
    texts: [
      { to: BEN, text: "MARKER-a" },
      { to: STRANGER, text: "MARKER-b" },
    ],
    request_id: "MARKER-2",
  };
  const held = await call("send_batch", batch);
  assert.equal(held.state, "waiting_for_approval");
  assert.match(held.help ?? "", /outbox -- approve/);
  const { send_id } = held;
  assert.equal((await call("send_batch", batch)).send_id, send_id);
  assert.equal(
    (await call("get_send_status", { send_id })).state,
    "waiting_for_approval",
  );
  assert.deepEqual((await call("cancel_send", { send_id })).counts, {
    cancelled: 2,
  });

  assert.match(log(), /reply: queued, 1 queued\n/);
  assert.match(log(), /waiting_for_approval \(approval\), 2 queued/);
  assert.match(log(), /cancel_send: .*2 cancelled/);
  assert.doesNotMatch(log(), /MARKER|Ana|Ben|5550100/);
  assert.ok(!log().includes(send_id) && !log().includes(chatId(ANA)));
});

test("never asks the user through hilo", async (t) => {
  const { fixture } = setUp(t);
  const client = new Client(
    { name: "lata-test", version: "0.0.0" },
    { capabilities: { elicitation: { form: {} } } },
  );
  let questions = 0;
  client.setRequestHandler(ElicitRequestSchema, () => {
    questions += 1;
    return { action: "accept", content: {} };
  });
  t.after(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["src/remote.ts"],
      env: { ...fixture.env, ...SENDING, LATA_ALLOW_CHATS: "all" },
      stderr: "ignore",
    }),
  );
  const result = await client.callTool({
    name: "send_message",
    arguments: { to: ANA, text: "hello", request_id: "1" },
  });
  const [content] = result.content as [{ text: string }];
  assert.equal(JSON.parse(content.text).state, "waiting_for_approval");
  assert.equal(questions, 0);
});

test("never allows a sender by itself, or logs who it is", async (t) => {
  const { fixture, stranger, raw, history, log } = await start(t);
  const early = await raw("allow_sender", { sender: STRANGER });
  assert.match(early.text, /listed in withheld/);
  fixture.message({ text: "MARKER", ...stranger });
  const { isError, text } = await raw("allow_sender", { sender: STRANGER });
  assert.ok(isError);
  assert.match(text, /no phone is connected.*npm run senders/);
  assert.deepEqual((await history({ chat: chatId(STRANGER) })).messages, []);
  assert.match(log(), /allow_sender: refused/);
  assert.doesNotMatch(log(), /MARKER|5550100/);
});

test("a request from the Mac looks missing, and its id never gets out", async (t) => {
  const { fixture, raw, log } = await start(t, SENDING);
  const outbox = new Outbox(fixture.outboxPath);
  t.after(() => outbox.close());
  const { id } = outbox.add({
    key: "a",
    items: [{ target: { kind: "person", handle: STRANGER }, text: "secret" }],
    isFree: false,
    freePerHour: 10,
  });
  for (const tool of ["get_send_status", "cancel_send"]) {
    const answer = await raw(tool, { send_id: id });
    assert.ok(answer.isError);
    assert.deepEqual(answer, await raw(tool, { send_id: "made-up" }));
  }
  const send = (args: object) =>
    raw("send_message", { to: BEN, text: "hi", request_id: "a", ...args });
  const blocked = await send({});
  assert.ok(blocked.isError);
  assert.match(blocked.text, /something else is waiting/);
  assert.doesNotMatch(blocked.text, /send_id|1 text|since/);
  assert.deepEqual(
    await send({ replaces: id }),
    await send({ replaces: "made-up" }),
  );
  assert.equal(outbox.get(id).items[0]?.state, "queued");
  assert.match(log(), /send_message: refused/);
  assert.ok(!log().includes(id));
});

test("sending to a guessed chat looks the same whether it is quiet, denied or missing", async (t) => {
  const { fixture, ana, ben, raw } = await start(t, {
    ...SENDING,
    LATA_DENY_CHATS: BEN,
  });
  fixture.message({ text: "old", ...ana, at: daysAgo(8) });
  fixture.message({ text: "denied", ...ben });
  const answers = await Promise.all(
    [ANA, BEN, "+15550100077"].map((handle) =>
      raw("send_message", {
        to: chatId(handle),
        text: "hi",
        request_id: handle,
      }),
    ),
  );
  const replies = await Promise.all(
    [ANA, BEN, "+15550100077"].map((handle) =>
      raw("reply", {
        chat_id: chatId(handle),
        text: "hi",
        request_id: `reply-${handle}`,
      }),
    ),
  );
  for (const answer of [...answers, ...replies]) {
    assert.ok(answer.isError);
    assert.match(answer.text, /Chat not found/);
    assert.deepEqual(answer, answers[0]);
  }
});

test("sends count as calls, and a refused one says how to repeat it", async (t) => {
  const { raw } = await start(t, {
    ...SENDING,
    LATA_REMOTE_CALLS_PER_HOUR: "1",
  });
  await raw("get_send_status", { send_id: "made-up" });
  const args = { to: ANA, text: "hi", request_id: "1" };
  const { isError, text } = await raw("send_message", args);
  assert.ok(isError);
  assert.match(text, /Too many calls.*Nothing was sent.*same request_id/);
});

test("turning sending off cancels what came through hilo, not from the Mac", async (t) => {
  const { fixture } = setUp(t);
  const outbox = new Outbox(fixture.outboxPath);
  t.after(() => outbox.close());
  const add = (isRemote: boolean) =>
    outbox.add({
      key: "a",
      items: [{ target: { kind: "person", handle: ANA }, text: "MARKER" }],
      isFree: true,
      freePerHour: 10,
      isRemote,
    }).id;
  const ids = [add(true), add(false)];
  const { stderr } = spawnSync(process.execPath, ["src/remote.ts"], {
    env: { ...process.env, ...fixture.env, LATA_ALLOW_CHATS: "all" },
    encoding: "utf8",
    input: "",
  });
  assert.match(stderr, /sending is off, so 1 texts were cancelled/);
  assert.deepEqual(
    ids.map((id) => outbox.get(id).items[0]?.state),
    ["cancelled", "queued"],
  );
});

const NO_ACCESS = /turned off remote access.*npm run access -- resume/;

test("without permission, refuses every tool, also after a restart", async (t) => {
  for (const file of [
    undefined,
    "damaged",
    '{"on_for":null}',
    '{"on_for":"other.example.test"}',
    "{}",
  ]) {
    const { fixture, client, raw, log } = await start(t, SENDING);
    const { tools } = await client.listTools();
    assert.ok(!(await raw("list_messages_since", {})).isError);
    if (file === undefined) rmSync(fixture.accessPath);
    else writeFileSync(fixture.accessPath, file);
    for (const { name } of [...tools, { name: "made-up" }]) {
      const { isError, text } = await raw(name, {});
      assert.ok(isError);
      assert.match(text, NO_ACCESS);
    }
    assert.match((await raw("reply", {})).text, /Nothing was sent/);
    assert.equal(log().match(/access is off; refusing/g)?.length, 1);
    // Nobody can turn it on from the internet.
    for (const method of ["access/resume", "certificates/resume"]) {
      await assert.rejects(client.request({ method }, z.looseObject({})));
    }

    const again = spawnSync(process.execPath, ["src/remote.ts"], {
      env: { ...fixture.env, LATA_ALLOW_CHATS: "all" },
      encoding: "utf8",
      input: `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_messages_since", arguments: {} },
      })}\n`,
    });
    assert.match(again.stdout, NO_ACCESS);
    assert.match(again.stderr, /access is off.*npm run access -- resume/);
    assert.doesNotMatch(again.stderr, /delete/);
  }
});

test("a pause stops remote agents at once, and only hilo's command ends it", async (t) => {
  const { fixture, raw, client } = await start(t, SENDING);
  const outbox = new Outbox(fixture.outboxPath);
  t.after(() => outbox.close());
  const add = (isRemote: boolean, isFree: boolean) =>
    outbox.add({
      key: String(isFree),
      items: [{ target: { kind: "person", handle: ANA }, text: "MARKER" }],
      isFree,
      freePerHour: 10,
      isRemote,
    }).id;
  const ids = [add(true, true), add(false, true), add(true, false)];
  const run = (program: string, ...args: string[]) =>
    spawnSync(process.execPath, [`src/${program}.ts`, ...args], {
      env: fixture.env,
      encoding: "utf8",
    });
  const status = run("remote-cli", "status").stdout;
  assert.match(status, /is on.*mac\.example\.test/);
  // So that the user can see if hilo's lata uses another one.
  assert.ok(status.includes(fixture.accessPath));
  const paused = run("remote-cli", "pause");
  assert.equal(paused.status, 0);
  assert.match(paused.stdout, /Paused.*npm run access -- resume/);
  assert.match(paused.stdout, /cancelled: 2/);
  assert.ok(paused.stdout.includes(fixture.accessPath));
  assert.ok(paused.stdout.includes(fixture.outboxPath));
  assert.deepEqual(
    ids.map((id) => outbox.get(id).items[0]?.state),
    ["cancelled", "queued", "cancelled"],
  );
  assert.match((await raw("list_messages_since", {})).text, NO_ACCESS);
  assert.match(run("remote-cli", "status").stdout, /is off/);

  for (const args of [
    [],
    ["--certificates-checked"],
    ["--certificates-checked", fixture.host, "--later"],
    ["--certificates-checked", "--later"],
    ["--certificates-checked", "--later.option"],
    ["--certificates-checked", "not a host"],
  ]) {
    const byHand = run("resume-remote", ...args);
    assert.equal(byHand.status, 2);
    assert.match(byHand.stderr, /npm run access -- resume/);
  }
  assert.ok((await raw("list_messages_since", {})).isError);
  // Also when the file is damaged.
  writeFileSync(fixture.accessPath, "damaged");
  assert.match(run("remote-cli", "status").stdout, /can't read.*resume/);
  const resumed = run("resume-remote", "--certificates-checked", fixture.host);
  assert.equal(resumed.status, 0);
  assert.equal(resumed.stdout, `${fixture.accessPath}\n`);
  assert.ok(!(await raw("list_messages_since", {})).isError);

  // A test database must never open a real dialog.
  const alert = { method: "certificates/alert", params: { message: "MARKER" } };
  assert.deepEqual(await client.request(alert, z.looseObject({})), {
    alerted: false,
  });
});

test("an older hilo, which doesn't say its hostname, gets no access", async (t) => {
  const { raw, log } = await start(t, { LATA_REMOTE_HOST: "" });
  assert.match((await raw("list_messages_since", {})).text, NO_ACCESS);
  assert.match(log(), /which hostname it serves. Update hilo/);
});

test("what is left to send is cancelled when starting without permission", async (t) => {
  for (const file of [undefined, "damaged"]) {
    const { fixture } = setUp(t);
    const outbox = new Outbox(fixture.outboxPath);
    t.after(() => outbox.close());
    const { id } = outbox.add({
      key: "a",
      items: [{ target: { kind: "person", handle: ANA }, text: "MARKER" }],
      isFree: true,
      freePerHour: 10,
      isRemote: true,
    });
    if (file === undefined) rmSync(fixture.accessPath);
    else writeFileSync(fixture.accessPath, file);
    const { stderr } = spawnSync(process.execPath, ["src/remote.ts"], {
      env: { ...fixture.env, ...SENDING, LATA_ALLOW_CHATS: "all" },
      encoding: "utf8",
      input: "",
    });
    assert.match(stderr, /remote access is off, so 1 texts were cancelled/);
    assert.equal(outbox.get(id).items[0]?.state, "cancelled");
  }
});

test("the phone can't allow a sender for a cloud agent after a pause", async (t) => {
  // Sending is off, so no worker cancels anything.
  const { fixture, client } = await start(t);
  const config = loadConfig(fixture.env);
  const phones = new PhoneStore(config.phonePath);
  const phone = pairedPhone(phones);
  const outbox = new Outbox(config.outboxPath);
  t.after(() => outbox.close());
  const ask = (isRemote: boolean) => {
    const id = randomBytes(32).toString("base64url");
    outbox.startSenderPush(
      {
        sender: STRANGER,
        phone: phones.paired()?.credential.id ?? "",
        isRemote,
        isKnown: () => false,
      },
      () => ({
        sealed: { id, key: "key", sealed: new Uint8Array(1) },
        cancelProof: "proof",
        resultKey: "key",
      }),
    );
    return id;
  };
  const approve = (id: string) =>
    client.request(
      {
        method: "approval/answer",
        params: { id, answer: phone.approve(id) },
      },
      z.looseObject({ result: z.string() }),
    );
  const remote = ask(true);
  // As if the command had another outbox.
  new RemoteAccess(fixture.accessPath, null).pause(() => 0);
  assert.equal((await approve(remote)).result, "gone");
  assert.equal(existsSync(config.allowedSendersPath), false);
  // One from the Mac can still be approved.
  assert.equal((await approve(ask(false))).result, "approved");
});

test("stops cleanly when hilo stops it", async (t) => {
  const { fixture } = setUp(t);
  const child = spawn(process.execPath, ["src/remote.ts"], {
    env: {
      ...process.env,
      ...fixture.env,
      ...SENDING,
      LATA_ALLOW_CHATS: "all",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGKILL"));
  let log = "";
  for await (const chunk of child.stderr) {
    log += chunk;
    if (log.includes("ready for hilo")) break;
  }
  child.kill();
  const [code, signal] = await once(child, "exit");
  assert.deepEqual([code, signal], [0, null]);
});

test("stops with an error if its input can't be read", async (t) => {
  const { fixture } = setUp(t);
  const child = spawn(process.execPath, ["src/remote.ts"], {
    env: { ...process.env, ...fixture.env, LATA_ALLOW_CHATS: "all" },
    stdio: ["pipe", "ignore", "ignore"],
  });
  t.after(() => child.kill("SIGKILL"));
  child.stdin.on("error", () => {});
  child.stdin.write("x".repeat(300 * 1024));
  const [code] = await once(child, "exit");
  assert.equal(code, 1);
});
