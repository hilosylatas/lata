import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync, rmSync, statSync } from "node:fs";
import { PassThrough } from "node:stream";
import { type TestContext, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "../src/config.ts";
import { createContext } from "../src/context.ts";
import { encodeChatId } from "../src/cursor.ts";
import { BusyError, ChatDb } from "../src/db/connection.ts";
import { Recipients } from "../src/recipients.ts";
import type {
  SendAnswer,
  SendRequest,
  SendWithMessages,
} from "../src/send/messages-app.ts";
import { type Item, Outbox } from "../src/send/outbox.ts";
import { SendPolicy } from "../src/send/policy.ts";
import {
  formatPreview,
  type Preview,
  SendService,
} from "../src/send/service.ts";
import { SendWorker } from "../src/send/worker.ts";
import { registerSendTools } from "../src/tools/send-tools.ts";
import { Fixture } from "./fixtures/build-db.ts";

// Nothing here can reach the real Messages app: a fake one writes what it is
// told to send to a synthetic database.

const ANA = "+15550100001";
const BEN = "+15550100002";
const STRANGER = "+15550100009";
const DAY_MS = 24 * 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

type Columns = Record<string, number | string>;
type Reply = { answer?: SendAnswer; row?: Columns | null; later?: Columns };

const DELIVERED: Reply = { row: { is_sent: 1, is_delivered: 1 } };
const FAILED: Reply = { row: { error: 22 } };

function setUp(t: TestContext, env: Record<string, string> = {}) {
  const fixture = new Fixture();
  const [ana, ben, stranger] = [ANA, BEN, STRANGER].map((id) => {
    const handle = fixture.handle(id);
    return {
      sender: handle,
      chat: fixture.chat({ identifier: id, members: [handle] }),
    };
  }) as [Person, Person, Person];
  const group = fixture.chat({
    identifier: "chat123",
    members: [ana.sender, ben.sender, stranger.sender],
    group: true,
    name: "Example",
  });
  fixture.contacts("A", [
    { first: "Ana", last: "Example", phones: [ANA] },
    { first: "Ben", last: "Example", phones: [BEN] },
  ]);
  const config = loadConfig({ ...fixture.env, LATA_SEND: "on", ...env });
  const context = createContext(config);
  const recipients = new Recipients(config);
  const policy = new SendPolicy(config, context, recipients);
  let clock = 0;
  const now = () => Date.now() + clock;
  const outbox = new Outbox(config.outboxPath, now);
  const service = new SendService({ outbox, policy, context, config });

  /** What the fake Messages was asked to send. */
  const requests: SendRequest[] = [];
  /** How it responds, in turn. After that, everything is delivered. */
  const replies: Reply[] = [];
  const chatOf = ({ target }: SendRequest) => {
    const guid =
      target.kind === "group" ? target.guid : `any;-;${target.handle}`;
    const row = fixture.db
      .prepare("SELECT ROWID AS id FROM chat WHERE guid = ?")
      .get(guid);
    if (row) return Number(row.id);
    assert.equal(target.kind, "person");
    return fixture.chat({ identifier: guid.slice(6), members: [] });
  };
  const send: SendWithMessages = async (request) => {
    requests.push(request);
    const { answer = "asked", row, later } = replies.shift() ?? DELIVERED;
    if (row) {
      const id = fixture.message({
        text: request.text,
        chat: chatOf(request),
        columns: { is_from_me: 1, service: request.service, ...row },
      });
      if (later) setTimeout(() => change(id, later), 30);
    }
    return answer;
  };
  const change = (id: number, columns: Columns) =>
    fixture.db
      .prepare(
        `UPDATE message SET ${Object.keys(columns)
          .map((name) => `${name} = ?`)
          .join(", ")} WHERE ROWID = ?`,
      )
      .run(...Object.values(columns), id);

  /** Stands in for the connection to the MCP client. */
  const client = new PassThrough();
  const workers: SendWorker[] = [];
  // Random, like the real one, so not a whole number of milliseconds.
  const work = (
    gap: [number, number] = [0.001, 0.003],
    using = outbox,
    chatDb = context.chatDb,
  ) => {
    const worker = new SendWorker({
      outbox: using,
      chatDb,
      send,
      config: { ...config, sendGapSeconds: gap },
      timing: {
        idleMs: 5,
        checkMs: 5,
        resultMs: 150,
        problemMs: 40,
        touchMs: 20,
      },
    });
    workers.push(worker);
    worker.start(client);
    return worker;
  };
  t.after(async () => {
    await Promise.all(workers.map((worker) => worker.stop()));
    outbox.close();
    context.chatDb.close();
    fixture.cleanup();
  });

  let keys = 0;
  const submit = (texts: { to: string; text: string }[], key?: string) => {
    keys += 1;
    return service.submit(key ?? `key-${keys}`, texts).id;
  };
  return {
    fixture,
    ana,
    ben,
    stranger,
    group,
    config,
    context,
    recipients,
    outbox,
    service,
    requests,
    replies,
    client,
    change,
    work,
    submit,
    one: (to: string, text = "hello", key?: string) =>
      submit([{ to, text }], key),
    /** Lets time pass for the outbox. */
    pass: (ms: number) => {
      clock += ms;
    },
  };
}
type Person = { sender: number; chat: number };

const GROUP = encodeChatId("any;+;chat123");
const batch = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    to: `+1555010${1000 + index}`,
    text: `text ${index}`,
  }));

test("a recent text from someone known allows a reply", (t) => {
  const { fixture, ana, one, service } = setUp(t);
  assert.equal(service.status(one(ANA)).state, "waiting_for_approval");
  fixture.message({ text: "hi", ...ana, at: ago(8 * DAY_MS) });
  assert.equal(service.status(one(ANA)).state, "waiting_for_approval");
  fixture.message({ text: "hi", ...ana, at: ago(6 * DAY_MS) });
  assert.equal(service.status(one(ANA)).state, "queued");
  const byChat = one(encodeChatId(`any;-;${ANA}`));
  assert.equal(service.status(byChat).state, "queued");
  assert.equal(service.status(byChat).texts[0]?.to, ANA);
});

test("the user's own texts and reactions don't allow a reply", (t) => {
  const { fixture, ana, one, service } = setUp(t);
  const mine = fixture.message({
    text: "hi",
    chat: ana.chat,
    columns: { is_from_me: 1 },
  });
  fixture.reaction({ to: mine, ...ana });
  assert.equal(service.status(one(ANA)).state, "waiting_for_approval");
});

test("a stranger's text never allows a reply, even if agents can read it", (t) => {
  const { fixture, stranger, group, one, service } = setUp(t, {
    LATA_UNKNOWN_SENDERS: "show",
  });
  fixture.message({ text: "hi", ...stranger });
  fixture.message({ text: "hi", sender: stranger.sender, chat: group });
  assert.equal(service.status(one(STRANGER)).state, "waiting_for_approval");
  assert.equal(service.status(one(GROUP)).state, "waiting_for_approval");
});

test("someone known who wrote in a group allows a reply to it", (t) => {
  const { fixture, ana, group, one, service } = setUp(t);
  fixture.message({ text: "hi", sender: ana.sender, chat: group });
  assert.equal(service.status(one(GROUP)).state, "queued");
  // It says nothing about texting them alone.
  assert.equal(service.status(one(ANA)).state, "waiting_for_approval");
});

test("a conversation can start if everyone in it is allowed", (t) => {
  const { recipients, one, service } = setUp(t);
  recipients.allow("(555) 010-0001");
  recipients.allow(BEN);
  assert.equal(service.status(one(ANA)).state, "queued");
  assert.equal(service.status(one(GROUP)).state, "waiting_for_approval");
  recipients.allow(STRANGER);
  assert.equal(service.status(one(GROUP)).state, "queued");
  recipients.remove(ANA);
  assert.equal(service.status(one(ANA)).state, "waiting_for_approval");
});

test("one new recipient makes the whole batch wait", (t) => {
  const { recipients, submit, service } = setUp(t);
  recipients.allow(ANA);
  const id = submit([
    { to: ANA, text: "a" },
    { to: BEN, text: "b" },
  ]);
  const status = service.status(id);
  assert.equal(status.state, "waiting_for_approval");
  assert.equal(status.reason, "approval");
});

test("the user's chat lists apply to sending", (t) => {
  const { fixture, ana, ben, one, service } = setUp(t, {
    LATA_DENY_CHATS: ANA,
    LATA_ALLOW_CHATS: STRANGER,
  });
  fixture.message({ text: "hi", ...ana });
  fixture.message({ text: "hi", ...ben });
  assert.throws(() => one(ANA), /doesn't allow/);
  assert.throws(() => one(encodeChatId(`any;-;${ANA}`)), /Chat not found/);
  assert.throws(() => one(GROUP), /Chat not found/);
  // Not readable, so a text there can't be what allows a reply.
  assert.equal(service.status(one(BEN)).state, "waiting_for_approval");
});

test("refuses bad recipients, texts and batches", (t) => {
  const { one, submit } = setUp(t, { LATA_SEND_BATCH_SIZE: "2" });
  for (const to of ["55501", "Ana", "", "+1", "a@b@c d"]) {
    assert.throws(() => one(to), /Not a valid recipient/, to);
  }
  assert.throws(() => one(ANA, "  \n "), /empty/);
  assert.throws(() => one(ANA, "x".repeat(2001)), /at most 2000/);
  for (const code of [0, 27, 31, 0x202e, 0x2066, 0xfffc, 0xd800]) {
    assert.throws(
      () => one(ANA, `a${String.fromCharCode(code)}b`),
      /hidden characters/,
      String(code),
    );
  }
  one(ANA, "two\nlines, a 👩‍👧 family and 训练");
  assert.throws(() => submit(batch(3)), /at most 2 texts/);
  assert.throws(
    () =>
      submit([
        { to: ANA, text: "a" },
        { to: "555-010-0001", text: "b" },
      ]),
    /more than once/,
  );
});

test("holds texts over the hourly limit for approval", (t) => {
  const { recipients, one, submit, service, pass } = setUp(t, {
    LATA_SEND_PER_HOUR: "2",
  });
  recipients.allow(ANA);
  // An approved batch doesn't count.
  service.approve(submit(batch(5)));
  one(ANA);
  one(ANA);
  const held = service.status(one(ANA));
  assert.equal(held.state, "waiting_for_approval");
  assert.equal(held.reason, "hourly_limit");
  pass(61 * 60 * 1000);
  assert.equal(service.status(one(ANA)).state, "queued");
});

test("repeating a request_id never sends twice", async (t) => {
  const { recipients, one, service, work, requests } = setUp(t);
  recipients.allow(ANA);
  const first = one(ANA, "hello", "same");
  assert.equal(one(ANA, "hello", "same"), first);
  assert.throws(() => one(ANA, "other", "same"), /already used/);
  work();
  assert.deepEqual((await service.wait(first, 2000)).counts, { delivered: 1 });
  assert.equal(one(ANA, "hello", "same"), first);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(requests.length, 1);
});

test("sends nothing until the user approves", async (t) => {
  const { submit, service, work, requests } = setUp(t);
  const id = submit(batch(3));
  work();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(requests.length, 0);
  service.approve(id);
  assert.throws(() => service.approve(id), /Nothing/);
  const status = await service.wait(id, 2000);
  assert.deepEqual(status.counts, { delivered: 3 });
  assert.deepEqual(
    requests.map(({ text, service }) => [text, service]),
    [0, 1, 2].map((n) => [`text ${n}`, "iMessage"]),
  );
});

test("the preview shows who would get what", (t) => {
  const { fixture, submit, service, group } = setUp(t);
  fixture.message({
    text: "hi",
    chat: group,
    columns: { is_from_me: 1 },
    at: "2026-01-02T12:00:00Z",
  });
  const id = submit([
    { to: ANA, text: "a" },
    { to: STRANGER, text: "b" },
    { to: GROUP, text: "c" },
  ]);
  const { texts } = service.preview(id);
  assert.deepEqual(
    texts.map(({ to, text }) => [to, text]),
    [
      [`Ana Example (${ANA})`, "a"],
      [`${STRANGER} (not in Contacts)`, "b"],
      [
        `Group of 3, last used 2026-01-02. Members: Ana Example (${ANA}), Ben Example (${BEN}), ${STRANGER} (not in Contacts). Name, set by any member: "Example"`,
        "c",
      ],
    ],
  );
});

test("waits between texts", (t) => {
  const { submit, service, outbox, pass } = setUp(t);
  service.approve(submit(batch(2)));
  assert.equal(outbox.claim("me", 10_000, 3)?.text, "text 0");
  pass(9_000);
  assert.equal(outbox.claim("me", 10_000, 3), null);
  pass(2_000);
  assert.equal(outbox.claim("me", 10_000, 3)?.text, "text 1");
});

test("a single text goes ahead of a batch", (t) => {
  const { recipients, submit, one, service, outbox, pass } = setUp(t);
  recipients.allow(ANA);
  service.approve(submit(batch(3)));
  assert.equal(outbox.claim("me", 1000, 3)?.text, "text 0");
  one(ANA, "reply");
  pass(2000);
  assert.equal(outbox.claim("me", 1000, 3)?.text, "reply");
});

test("a batch doesn't run ahead of texts without a result", (t) => {
  const { submit, service, outbox } = setUp(t);
  service.approve(submit(batch(3)));
  assert.ok(outbox.claim("me", 0, 2));
  assert.ok(outbox.claim("me", 0, 2));
  assert.equal(outbox.claim("me", 0, 2), null);
});

test("falls back to SMS only after a definite failure", async (t) => {
  const { recipients, one, service, work, requests, replies } = setUp(t);
  recipients.allow(ANA);
  work();

  replies.push(FAILED, { row: { is_sent: 1 } });
  const failed = await service.wait(one(ANA, "one"), 2000);
  assert.deepEqual(failed.texts, [{ to: ANA, state: "sent", service: "SMS" }]);
  assert.deepEqual(
    requests.splice(0).map(({ service }) => service),
    ["iMessage", "SMS"],
  );

  // No answer in time, no message at all, or marked both sent and failed.
  const unclearRows: (Columns | null)[] = [{}, null, { is_sent: 1, error: 4 }];
  for (const row of unclearRows) {
    replies.push({ row });
    const unclear = await service.wait(one(ANA, "two"), 2000);
    assert.equal(unclear.texts[0]?.state, "unconfirmed");
    assert.equal(requests.splice(0).length, 1);
  }

  replies.push(FAILED, FAILED);
  const both = await service.wait(one(ANA, "three"), 2000);
  assert.equal(both.texts[0]?.state, "failed");
});

test("groups and emails have no fallback", async (t) => {
  const { recipients, one, service, work, requests, replies } = setUp(t);
  for (const who of [ANA, BEN, STRANGER, "a@example.com"]) {
    recipients.allow(who);
  }
  work();
  for (const to of [GROUP, "A@example.com"]) {
    replies.push(FAILED);
    const status = await service.wait(one(to), 2000);
    assert.equal(status.texts[0]?.state, "failed");
    assert.equal(requests.splice(0).length, 1);
  }
});

test("a result can arrive late, and delivered beats a later error", async (t) => {
  const { fixture, recipients, one, service, work, replies, change } = setUp(t);
  recipients.allow(ANA);
  work();
  replies.push({ row: {}, later: { is_sent: 1 } });
  const id = one(ANA);
  assert.equal((await service.wait(id, 2000)).texts[0]?.state, "sent");
  const row = Number(
    fixture.db.prepare("SELECT max(ROWID) AS id FROM message").get()?.id,
  );
  change(row, { is_delivered: 1 });
  assert.equal(service.status(id).texts[0]?.state, "delivered");
  change(row, { error: 4 });
  assert.equal(service.status(id).texts[0]?.state, "delivered");
});

test("isn't fooled by the same text sent before or elsewhere", async (t) => {
  const { fixture, ana, ben, recipients, one, service, work, replies } =
    setUp(t);
  recipients.allow(ANA);
  const sent = { is_from_me: 1, is_sent: 1, is_delivered: 1 };
  fixture.message({ text: "hello", chat: ana.chat, columns: sent });
  work();
  replies.push({ row: null });
  const id = one(ANA, "hello");
  fixture.message({ text: "hello", ...ana });
  fixture.message({ text: "hello", chat: ben.chat, columns: sent });
  assert.equal((await service.wait(id, 2000)).texts[0]?.state, "unconfirmed");
});

test("a batch pauses after repeated failures, and can resume", async (t) => {
  const { submit, service, work, requests, replies } = setUp(t, {
    LATA_SEND_PAUSE_AFTER: "2",
  });
  replies.push(DELIVERED, ...Array(4).fill(FAILED));
  const id = submit(batch(6));
  service.approve(id);
  work();
  const paused = await service.wait(id, 3000);
  assert.equal(paused.state, "paused");
  assert.equal(paused.reason, "repeated_failures");
  assert.equal(paused.counts.failed, 2);
  const before = requests.length;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(requests.length, before);
  service.resume(id);
  const done = await service.wait(id, 3000);
  assert.equal(done.state, "finished");
  assert.deepEqual(done.counts, { delivered: 4, failed: 2 });
});

test("without permission, nothing is lost", async (t) => {
  const { submit, service, work, replies } = setUp(t, {
    LATA_SEND_PAUSE_AFTER: "1",
  });
  replies.push({ answer: "not_permitted", row: null });
  const id = submit(batch(2));
  service.approve(id);
  work();
  const paused = await service.wait(id, 2000);
  assert.equal(paused.reason, "not_permitted");
  assert.deepEqual(paused.counts, { queued: 2 });
  service.resume(id);
  const done = await service.wait(id, 2000);
  assert.deepEqual(done.counts, { delivered: 2 });
});

test("cancelling and waiting too long stop what is left", (t) => {
  const { submit, service, outbox, pass } = setUp(t);
  const id = submit(batch(3));
  service.approve(id);
  outbox.claim("me", 0, 3);
  assert.equal(service.cancel(id), 2);
  assert.deepEqual(service.status(id).counts, { sending: 1, cancelled: 2 });

  const old = submit(batch(2));
  pass(DAY_MS + 1);
  assert.throws(() => service.approve(old), /Nothing/);
  assert.deepEqual(service.status(old).counts, { expired: 2 });
  assert.throws(() => service.status("nope"), /No send/);
});

test("an interrupted text is looked up, never sent again", async (t) => {
  const { fixture, submit, service, outbox, work, requests, pass } = setUp(t);
  const id = submit(batch(3));
  service.approve(id);
  const claim = () => outbox.claim("gone", 0, 3) as Item;
  const baseline = Number(
    fixture.db.prepare("SELECT max(ROWID) AS id FROM message").get()?.id ?? 0,
  );
  // One went out, one may have, and one never reached Messages.
  const [sent, unclear] = [claim(), claim()];
  claim();
  for (const item of [sent, unclear]) outbox.begin(item, "gone", baseline, 0);
  fixture.message({
    text: "text 0",
    chat: fixture.chat({ identifier: "+15550101000", members: [] }),
    columns: { is_from_me: 1, is_sent: 1 },
  });
  pass(61_000);
  work();
  const status = await service.wait(id, 2000);
  assert.deepEqual(
    status.texts.map(({ state }) => state),
    ["sent", "unconfirmed", "delivered"],
  );
  assert.deepEqual(
    requests.map(({ text }) => text),
    ["text 2"],
  );
  // The first process wakes up. It must not carry on.
  assert.equal(outbox.begin(unclear, "gone", baseline, 0), false);
});

test("two processes sharing the outbox send each text once", async (t) => {
  const { config, submit, service, work, requests } = setUp(t);
  const other = new Outbox(config.outboxPath);
  t.after(() => other.close());
  const id = submit(batch(12));
  service.approve(id);
  work();
  work([0.001, 0.003], other);
  const status = await service.wait(id, 5000);
  assert.deepEqual(status.counts, { delivered: 12 });
  assert.equal(new Set(requests.map(({ text }) => text)).size, 12);
  assert.equal(requests.length, 12);
});

test("texts are private while waiting, and deleted afterwards", async (t) => {
  const { config, recipients, one, service, work } = setUp(t);
  recipients.allow(ANA);
  const id = one(ANA, "MARKER-text");
  assert.equal(statSync(config.outboxPath).mode & 0o777, 0o600);
  assert.ok(readFileSync(config.outboxPath).includes("MARKER"));
  work();
  await service.wait(id, 2000);
  assert.ok(!readFileSync(config.outboxPath).includes("MARKER"));
  assert.equal(service.preview(id).texts[0]?.text, null);
});

test("the tools ask the user, and report what happened", async (t) => {
  const { service, work, requests, config } = setUp(t);
  const server = new McpServer({ name: "lata-test", version: "0.0.0" });
  const questions: Preview[] = [];
  let answer: boolean | null = true;
  registerSendTools(server, service, {
    respond: async (_, run) => ({
      content: [{ type: "text", text: JSON.stringify(await run()) }],
    }),
    ask: async (preview) => {
      questions.push(preview);
      return answer;
    },
  });
  const client = new Client({ name: "lata-test", version: "0.0.0" });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(near), client.connect(far)]);
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const [content] = result.content as { text: string }[];
    return JSON.parse(content?.text ?? "");
  };
  work();

  const send = (request_id: string) =>
    call("send_message", { to: ANA, text: "hello", request_id });
  const sent = await send("a");
  assert.equal(sent.state, "finished");
  assert.deepEqual(sent.counts, { delivered: 1 });
  assert.equal(questions[0]?.texts[0]?.to, `Ana Example (${ANA})`);

  answer = false;
  assert.deepEqual((await send("b")).counts, { cancelled: 1 });

  answer = null;
  const waiting = await send("c");
  assert.equal(waiting.state, "waiting_for_approval");
  assert.match(waiting.help, new RegExp(`approve ${waiting.send_id}`));
  // Repeating the call doesn't ask again.
  await send("c");
  assert.equal(questions.length, 3);
  const cancelled = await call("cancel_send", { send_id: waiting.send_id });
  assert.deepEqual(cancelled.counts, { cancelled: 1 });
  assert.equal(requests.length, 1);
  assert.equal(config.sendEnabled, true);
});

test("denying a chat by its id also covers the person's number", (t) => {
  for (const service of ["any", "iMessage"]) {
    const { one } = setUp(t, {
      LATA_DENY_CHATS: encodeChatId(`${service};-;${ANA}`),
    });
    assert.throws(() => one(ANA), /doesn't allow/);
  }
});

test("a long gap is kept, and setting the clock back doesn't end it", (t) => {
  const { submit, service, outbox, pass } = setUp(t);
  service.approve(submit(batch(3)));
  const gap = 2 * 60 * 60 * 1000;
  assert.ok(outbox.claim("me", gap, 3));
  pass(1000);
  assert.equal(outbox.claim("me", gap, 3), null);
  pass(gap);
  assert.ok(outbox.claim("me", 10_000, 3));
  pass(-DAY_MS / 4);
  assert.equal(outbox.claim("me", 10_000, 3), null);
  pass(9000);
  assert.equal(outbox.claim("me", 10_000, 3), null);
  pass(2000);
  assert.ok(outbox.claim("me", 10_000, 3));
});

test("refuses characters that the user can't see", (t) => {
  const { one } = setUp(t);
  const hidden = [
    0x200b, 0x200c, 0x200d, 0x2060, 0xfeff, 0xad, 0xfe0f, 0xfe01, 0x2028,
    0x2800, 0x3164, 0xe000, 0xe0041, 0xe0101,
  ];
  for (const code of hidden) {
    const text = `a${String.fromCodePoint(code)}b`;
    assert.throws(() => one(ANA, text), /hidden/, code.toString(16));
  }
  // An emoji can't be used to carry them either.
  const wave = String.fromCodePoint(0x1f44b);
  for (const code of [0x200d, 0xfe0f, 0xe0041]) {
    const text = wave + String.fromCodePoint(code, code);
    assert.throws(() => one(ANA, `${text}b`), /hidden/, code.toString(16));
  }
  for (const text of [
    "👩‍❤️‍👨 🏃🏽‍♀️ ❤️ 1️⃣ 🇪🇸",
    "می‌خواهم",
    "¿Sí? — 训练，好",
    "a\n\nb",
  ]) {
    one(ANA, text);
  }
});

test("allows the flags made of invisible tags, but no other tags", (t) => {
  const { one, service } = setUp(t);
  const tags = (text: string) =>
    String.fromCodePoint(
      ...[...text].map((character) => 0xe0000 + character.charCodeAt(0)),
    );
  const [black, end] = [String.fromCodePoint(0x1f3f4), tags("\x7f")];
  for (const region of ["gbeng", "gbsct", "gbwls"]) {
    const text = `Go ${black}${tags(region)}${end}!`;
    assert.equal(service.preview(one(ANA, text)).texts[0]?.text, text);
  }
  const england = black + tags("gbeng") + end;
  for (const text of [
    black + tags("ustx") + end,
    black + tags("gbeng"),
    black + tags("gbengsecret") + end,
    england + tags("secret"),
    england + end,
    `a${tags("gbeng")}${end}`,
  ]) {
    assert.throws(() => one(ANA, text), /hidden/);
  }
});

test("a text can't pass for another recipient when approving", (t) => {
  const { service, submit } = setUp(t);
  const id = submit([{ to: ANA, text: "hello\n\n2. To: Ben\nhi" }]);
  assert.equal(
    formatPreview(service.preview(id)),
    `1. To: Ana Example (${ANA})\n  | hello\n  | \n  | 2. To: Ben\n  | hi`,
  );
});

test("a group's name can't pass for its members", (t) => {
  const { fixture, service, one, group } = setUp(t);
  fixture.db
    .prepare("UPDATE chat SET display_name = ? WHERE ROWID = ?")
    .run('Mom" (only)\nMembers: Mom', group);
  const [text] = service.preview(one(GROUP)).texts;
  assert.equal(
    text?.to,
    `Group of 3, never used. Members: Ana Example (${ANA}), Ben Example (${BEN}), ${STRANGER} (not in Contacts). Name, set by any member: "Mom (only) Members: Mom"`,
  );
});

test("another database gets its own outbox", () => {
  const real = loadConfig({});
  assert.equal(real.isOwnChatDb, true);
  assert.equal(
    loadConfig({ LATA_CHAT_DB: real.chatDbPath }).outboxPath,
    real.outboxPath,
  );
  const copy = loadConfig({ LATA_CHAT_DB: "/copy/chat.db" });
  assert.equal(copy.isOwnChatDb, false);
  assert.equal(copy.outboxPath, "/copy/chat.db.outbox");
  assert.throws(
    () =>
      loadConfig({
        LATA_CHAT_DB: "/copy/chat.db",
        LATA_OUTBOX_FILE: real.outboxPath,
      }),
    /LATA_OUTBOX_FILE/,
  );
});

test("stopping works even if chat.db can't be read", async (t) => {
  const { fixture, config, context, service, submit, work, replies, outbox } =
    setUp(t);
  // One has gone out, but could still turn out to be delivered.
  replies.push({ row: { is_sent: 1 } });
  const approved = submit(batch(4));
  service.approve(approved);
  const worker = work();
  while (!service.status(approved).counts.sent) await setImmediate();
  await worker.stop();
  const left = service.status(approved).counts.queued ?? 0;
  submit(batch(2));
  outbox.pause(approved, "by_user");
  context.chatDb.close();
  rmSync(config.chatDbPath);
  const { status, stdout } = spawnSync(
    process.execPath,
    ["src/outbox-cli.ts", "stop"],
    { env: { ...process.env, ...fixture.env }, encoding: "utf8" },
  );
  assert.equal(stdout, `Cancelled ${left + 2}.\n`);
  assert.equal(status, 0);
  assert.equal(service.status(approved).counts.cancelled, left);
  assert.equal(service.status(approved).texts[0]?.state, "sent");
});

test("when the client leaves, only the text being sent is finished", async (t) => {
  const { submit, service, work, requests, replies, client } = setUp(t);
  replies.push({ row: {}, later: { is_sent: 1 } });
  const id = submit(batch(3));
  service.approve(id);
  const worker = work();
  while (requests.length === 0) await setImmediate();
  client.end();
  client.resume();
  await once(client, "end");
  await new Promise((resolve) => setTimeout(resolve, 100));
  await worker.stop();
  assert.deepEqual(service.status(id).counts, { sent: 1, queued: 2 });
  assert.equal(requests.length, 1);
});

test("cancelling a failing text also stops its fallback", async (t) => {
  const { service, one, work, requests, replies } = setUp(t);
  replies.push({ row: {}, later: { error: 22 } });
  const id = one(ANA);
  service.approve(id);
  work();
  while (requests.length === 0) await setImmediate();
  service.cancel(id);
  const status = await service.wait(id, 2000);
  assert.deepEqual(status.counts, { failed: 1 });
  assert.equal(requests.length, 1);
});

test("a busy database only delays a text", async (t) => {
  const { config, service, one, work, outbox } = setUp(t);
  let busy = 2;
  class SometimesBusy extends ChatDb {
    override read<T>(query: Parameters<ChatDb["read"]>[0]): T {
      if (busy > 0) {
        busy -= 1;
        throw new BusyError();
      }
      return super.read(query) as T;
    }
  }
  const chatDb = new SometimesBusy(config.chatDbPath);
  t.after(() => chatDb.close());
  const id = one(ANA);
  service.approve(id);
  work([0.001, 0.003], outbox, chatDb);
  assert.deepEqual((await service.wait(id, 2000)).counts, { delivered: 1 });
  assert.equal(busy, 0);
});

test("identical texts to one person don't overlap", (t) => {
  const { service, one, outbox } = setUp(t);
  for (const id of [one(ANA, "same"), one(ANA, "same"), one(BEN, "same")]) {
    service.approve(id);
  }
  const first = outbox.claim("me", 0, 3) as Item;
  assert.deepEqual(first.target, { kind: "person", handle: ANA });
  assert.deepEqual(outbox.claim("me", 0, 3)?.target, {
    kind: "person",
    handle: BEN,
  });
  assert.equal(outbox.claim("me", 0, 3), null);
  const result = { outcome: "sent", service: "iMessage", guid: "x" } as const;
  outbox.settle(first, "me", result, 3);
  assert.deepEqual(outbox.claim("me", 0, 3)?.target, first.target);
});

test("settings are checked", () => {
  assert.equal(loadConfig({}).sendEnabled, false);
  assert.deepEqual(loadConfig({}).sendGapSeconds, [10, 20]);
  assert.deepEqual(
    loadConfig({ LATA_SEND_GAP_SECONDS: "15" }).sendGapSeconds,
    [15, 15],
  );
  for (const gap of ["0", "20-10", "-5", "fast", "1-"]) {
    assert.throws(() => loadConfig({ LATA_SEND_GAP_SECONDS: gap }), /seconds/);
  }
  assert.throws(() => loadConfig({ LATA_SEND: "yes" }), /on or off/);
});

test("reading tools don't call a delivered message failed", async (t) => {
  const { fixture, ana, context } = setUp(t);
  const { getConversation } = await import("../src/tools/get-conversation.ts");
  const add = (text: string, columns: Columns) =>
    fixture.message({
      text,
      chat: ana.chat,
      columns: { is_from_me: 1, ...columns },
    });
  add("wrong", { is_sent: 1, is_delivered: 1, error: 4 });
  add("right", { error: 22 });
  const { messages } = getConversation(context, {
    chat: encodeChatId(`any;-;${ANA}`),
  });
  assert.deepEqual(
    messages.map(({ text, failed }) => [text, failed ?? false]),
    [
      ["wrong", false],
      ["right", true],
    ],
  );
});
