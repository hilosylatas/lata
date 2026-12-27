import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import { encodeChatId, encodeCursor } from "../src/cursor.ts";
import { hasMessageSince } from "../src/db/queries.ts";
import { msToAppleTime } from "../src/decode/timestamp.ts";
import { newPairing, pairingLink } from "../src/phone/pairing.ts";
import { approvalNotice, seal } from "../src/send/approval.ts";
import { Outbox } from "../src/send/outbox.ts";
import type { ConversationResult } from "../src/tools/get-conversation.ts";
import type { ListMessagesResult } from "../src/tools/list-messages-since.ts";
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

test("offers only the read tools, and doesn't mention the others", async (t) => {
  const { client, raw } = await start(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), [
    "get_conversation",
    "list_messages_since",
  ]);
  assert.doesNotMatch(JSON.stringify(tools), /add_filter|allow_sender/);
  for (const name of ["add_filter", "allow_sender", "remove_filter"]) {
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

const CONTENT = { code: "123456", expires_at: "", texts: [] };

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
  outbox.ask(id, ANA, () => ({ text: "MARKER-notice", sealed }));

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

test("agents never see the user's replies about approval", async (t) => {
  const { fixture, ana, list, history } = await start(t);
  fixture.contacts("B", [
    { first: "Me", phones: ["+15550100050"], emails: ["me@example.com"] },
  ]);
  const { next_cursor: cursor } = await list();
  // As Messages stores a text between two of the user's own addresses.
  const mine = ["+15550100050", "me@example.com"].map((id) => {
    const handle = fixture.handle(id);
    const chat = fixture.chat({ identifier: id, members: [handle] });
    return { id, handle, chat };
  });
  const group = fixture.chat({
    identifier: "chat123",
    members: [ana.sender],
    group: true,
  });
  for (const { id, handle, chat } of mine) {
    const columns = { destination_caller_id: id };
    for (const text of ["123456", " C\n", "c", "note 123456"]) {
      const sent = fixture.message({
        text,
        chat,
        columns: { ...columns, is_from_me: 1, is_sent: 1 },
      });
      fixture.message({ text, chat, sender: handle, columns });
      if (text === "123456") {
        fixture.reaction({ chat, to: sent, columns: { is_from_me: 1 } });
      }
    }
  }
  // Anywhere else, these are ordinary texts.
  fixture.message({ text: "123456", ...ana });
  fixture.message({ text: "c", chat: group, sender: ana.sender });

  const own = [null, "note 123456", "note 123456"];
  const page = await list({ cursor });
  assert.deepEqual(texts(page), [...own, ...own, "123456", "c"]);
  for (const message of page.messages) {
    assert.notEqual(message.reaction?.to_text, "123456");
  }
  assert.equal(page.omitted, 12);
  for (const { id } of mine) {
    const result = await history({ chat: chatId(id) });
    assert.deepEqual(texts(result), own);
    assert.equal(result.messages[0]?.reaction?.to_text, null);
    assert.equal(result.omitted, 6);
  }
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

test("agents never see the link for approving, or its key", async (t) => {
  const { fixture, ana, list, history } = await start(t);
  const { next_cursor: cursor } = await list();
  const sealed = seal(CONTENT);
  const text = approvalNotice({
    page: "https://page.example.com/",
    host: "mac.example.com",
    count: 2,
    code: "123456",
    sealed,
    isReplacement: false,
    alsoAllows: null,
  });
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
