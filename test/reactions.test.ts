import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { encodeChatId, encodeCursor } from "../src/cursor.ts";
import type { ConversationResult } from "../src/tools/get-conversation.ts";
import type { ListMessagesResult } from "../src/tools/list-messages-since.ts";
import { Fixture } from "./fixtures/build-db.ts";

// These tests run the real servers against a synthetic database. Ana is in
// Contacts and Ben is not.

const ANA = "+15550100001";
const BEN = "+15550100002";
const ME = { is_from_me: 1 };
const daysAgo = (days: number) =>
  new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

async function start(
  t: TestContext,
  { server = "server", env = {} as Record<string, string> } = {},
) {
  const fixture = new Fixture();
  const ana = fixture.handle(ANA);
  const ben = fixture.handle(BEN);
  const direct = fixture.chat({ identifier: ANA, members: [ana] });
  const group = fixture.chat({
    identifier: "chat123",
    members: [ana, ben],
    group: true,
  });
  fixture.contacts("A", [{ first: "Ana", phones: [ANA] }]);
  const client = new Client({ name: "lata-test", version: "0.0.0" });
  t.after(async () => {
    await client.close();
    fixture.cleanup();
  });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [`src/${server}.ts`],
      env: { ...fixture.env, LATA_ALLOW_CHATS: "all", ...env },
      stderr: "ignore",
    }),
  );
  const call = async <T>(name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const [content] = result.content as { text: string }[];
    assert.ok(!result.isError, content?.text);
    // The reaction row's own text must never be returned.
    assert.doesNotMatch(content?.text ?? "", /Liked/);
    return JSON.parse(content?.text ?? "") as T;
  };
  const list = (cursor = encodeCursor(0)) =>
    call<ListMessagesResult>("list_messages_since", { cursor });
  const history = (guid: string) =>
    call<ConversationResult>("get_conversation", { chat: encodeChatId(guid) });
  return { fixture, ana, ben, direct, group, call, list, history };
}

const reactions = ({ messages }: Pick<ListMessagesResult, "messages">) =>
  messages.flatMap(({ reaction }) => (reaction ? [reaction] : []));

test("shows an answer given as a reaction, in both directions and tools", async (t) => {
  const { fixture, ana, direct, list, history } = await start(t);
  const asked = fixture.message({
    text: "Tuesday at 3?",
    chat: direct,
    columns: ME,
  });
  const request = fixture.message({
    text: "Can you bring chairs?",
    sender: ana,
    chat: direct,
  });
  const { next_cursor: cursor } = await list();

  // The originals came in an earlier poll.
  fixture.reaction({ to: asked, sender: ana, chat: direct });
  fixture.reaction({ to: request, chat: direct, columns: ME });
  const page = await list(cursor);
  const [theirs, mine] = page.messages;
  assert.deepEqual(theirs?.from, { name: "Ana", handle: ANA });
  assert.equal(theirs?.text, null);
  assert.deepEqual(theirs?.attachments, []);
  assert.equal(mine?.from_me, true);
  const expected = [
    { emoji: "👍", to_id: "message-1", to_text: "Tuesday at 3?" },
    { emoji: "👍", to_id: "message-2", to_text: "Can you bring chairs?" },
  ];
  assert.deepEqual(reactions(page), expected);
  assert.equal(page.omitted, 0);
  assert.deepEqual((await list(page.next_cursor)).messages, []);
  const conversation = await history(`any;-;${ANA}`);
  assert.equal(conversation.messages.length, 4);
  assert.deepEqual(
    conversation.messages.flatMap(({ reaction }) => reaction ?? []),
    expected,
  );
});

test("reads every kind of reaction, link and removal", async (t) => {
  const { fixture, ana, direct, list } = await start(t);
  const long = "é😀".repeat(80);
  const to = fixture.message({ text: long, chat: direct, columns: ME });
  const from = { to, sender: ana, chat: direct };
  fixture.reaction({ ...from, type: 2000, prefix: "bp:" });
  fixture.reaction({ ...from, type: 2003, prefix: "" });
  fixture.reaction({
    ...from,
    type: 2006,
    emoji: "🎉",
    prefix: "p:12/",
    columns: { service: "SMS" },
  });
  fixture.reaction({ ...from, type: 2007 });
  fixture.reaction({ ...from, type: 3001 });
  fixture.reaction({ ...from, type: 3006, emoji: "🎉" });
  const shown = reactions(await list());
  assert.deepEqual(
    shown.map(({ emoji, removed }) => [emoji, removed]),
    [
      ["❤️", undefined],
      ["😂", undefined],
      ["🎉", undefined],
      [null, undefined],
      ["👍", true],
      ["🎉", true],
    ],
  );
  for (const { to_id, to_text } of shown) {
    assert.equal(to_id, "message-1");
    assert.equal(to_text, `${"é😀".repeat(50)}…`);
  }
});

test("omits others' reactions to each other, and ones it can't place", async (t) => {
  const { fixture, ana, ben, direct, group, list } = await start(t, {
    env: { LATA_UNKNOWN_SENDERS: "show" },
  });
  const theirs = fixture.message({ text: "x", sender: ben, chat: group });
  const elsewhere = fixture.message({
    text: "MARKER",
    chat: direct,
    columns: ME,
  });
  const deleted = fixture.message({
    text: "MARKER",
    chat: null,
    columns: ME,
    at: daysAgo(1),
  });
  const { next_cursor: cursor } = await list();
  const from = { sender: ana, chat: group };
  fixture.reaction({ ...from, to: theirs });
  fixture.reaction({ ...from, to: elsewhere });
  fixture.reaction({ ...from, to: deleted });
  fixture.reaction({ ...from, to: theirs, prefix: "p:0/missing-" });
  fixture.reaction({ ...from, to: theirs, type: 4000 });
  const page = await list(cursor);
  assert.deepEqual(page.messages, []);
  assert.equal(page.omitted, 5);
});

test("withholds strangers' reactions, and never quotes strangers", async (t) => {
  const { fixture, ben, group, list, history } = await start(t);
  const mine = fixture.message({ text: "hello", chat: group, columns: ME });
  const theirs = fixture.message({ text: "MARKER", sender: ben, chat: group });
  const { next_cursor: cursor } = await list();
  fixture.reaction({ to: mine, sender: ben, chat: group });
  fixture.reaction({ to: theirs, chat: group, columns: ME });

  const page = await list(cursor);
  const conversation = await history("any;+;chat123");
  assert.equal(page.withheld[0]?.handle, BEN);
  assert.equal(page.withheld[0]?.count, 1);
  assert.equal(conversation.withheld[0]?.count, 2);
  const expected = [{ emoji: "👍", to_id: "message-2", to_text: null }];
  assert.deepEqual(reactions(page), expected);
  assert.deepEqual(
    conversation.messages.flatMap(({ reaction }) => reaction ?? []),
    expected,
  );
  assert.doesNotMatch(JSON.stringify([page, conversation]), /MARKER/);
});

test("a new reaction doesn't reveal text past the history limit", async (t) => {
  const { fixture, ana, direct, list, history } = await start(t, {
    server: "remote",
  });
  const at = daysAgo(8);
  const mine = fixture.message({
    text: "MARKER",
    chat: direct,
    columns: ME,
    at,
  });
  const theirs = fixture.message({
    text: "MARKER",
    sender: ana,
    chat: direct,
    at,
  });
  fixture.reaction({ to: mine, sender: ana, chat: direct, at });
  fixture.reaction({ to: mine, sender: ana, chat: direct });
  fixture.reaction({ to: theirs, chat: direct, columns: ME });

  const page = await list();
  const conversation = await history(`any;-;${ANA}`);
  assert.equal(page.omitted_as_old, 3);
  for (const { messages } of [page, conversation]) {
    assert.deepEqual(
      messages.map(({ reaction }) => [reaction?.to_id, reaction?.to_text]),
      [
        ["message-1", null],
        ["message-2", null],
      ],
    );
  }
  assert.doesNotMatch(JSON.stringify([page, conversation]), /MARKER/);
});

test("saved filters hide reactions by sender or chat, never by text", async (t) => {
  const { fixture, ana, direct, call, list } = await start(t);
  const to = fixture.message({
    text: "code 123456",
    chat: direct,
    columns: ME,
  });
  const { next_cursor: cursor } = await list();
  fixture.reaction({ to, sender: ana, chat: direct });

  for (const [conditions, hidden] of [
    [{ text_contains: ["code"] }, false],
    [{ number_length: { min: 6, max: 6 } }, false],
    [{ sender: ANA, text_contains: ["code"] }, false],
    [{ sender: ANA }, true],
    [{ chat_id: encodeChatId(`any;-;${ANA}`) }, true],
  ] as const) {
    const { added } = await call<{ added: { id: string } }>(
      "add_filter",
      conditions,
    );
    const page = await list(cursor);
    assert.equal(page.messages.length, hidden ? 0 : 1);
    // A text filter also hides the user's own message, so it isn't quoted.
    const quoted = "sender" in conditions ? "code 123456" : null;
    if (!hidden) assert.equal(reactions(page)[0]?.to_text, quoted);
    assert.equal(page.omitted_by_filter[added.id], hidden ? 1 : undefined);
    await call("remove_filter", { id: added.id });
  }
});

test("a reaction doesn't quote a message that a saved filter hides", async (t) => {
  const { fixture, ana, direct, call, list, history } = await start(t);
  const before = (await list()).next_cursor;
  const text = "your code is 123456";
  const to = fixture.message({ text, sender: ana, chat: direct });
  const { next_cursor: cursor } = await list(before);
  fixture.reaction({ to, chat: direct, columns: ME });

  for (const [conditions, filtered] of [
    [{ text_contains: ["code"] }, true],
    [{ number_length: { min: 6, max: 6 } }, true],
    [{ sender: ANA }, true],
    [{ sender: ANA, text_contains: ["code"] }, true],
    [{ sender: ANA, text_contains: ["other"] }, false],
    [{ sender: BEN }, false],
  ] as const) {
    const { added } = await call<{ added: { id: string } }>(
      "add_filter",
      conditions,
    );
    // The reaction itself is still returned, and not counted as hidden.
    const page = await list(cursor);
    const expected = { emoji: "👍", to_id: "message-1" };
    assert.deepEqual(reactions(page), [
      { ...expected, to_text: filtered ? null : text },
    ]);
    assert.deepEqual(page.omitted_by_filter, {});
    const { messages } = await history(`any;-;${ANA}`);
    assert.equal(messages.at(-1)?.reaction?.to_text, text);
    await call("remove_filter", { id: added.id });
  }
});
