import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync, rmSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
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
import { createTexts } from "../src/i18n.ts";
import { PhoneStore } from "../src/phone/store.ts";
import { Recipients } from "../src/recipients.ts";
import { seal } from "../src/send/approval.ts";
import {
  answerFor,
  type SendAnswer,
  type SendRequest,
  type SendWithMessages,
} from "../src/send/messages-app.ts";
import { type Item, Outbox } from "../src/send/outbox.ts";
import { SendPolicy } from "../src/send/policy.ts";
import { formatRecipient } from "../src/send/recipient.ts";
import {
  formatPreview,
  type Preview,
  SendService,
} from "../src/send/service.ts";
import { SendWorker } from "../src/send/worker.ts";
import { registerSendTools } from "../src/tools/send-tools.ts";
import { pairedPhone } from "./fake-phone.ts";
import { Fixture } from "./fixtures/build-db.ts";

// Nothing here can reach a push service or the real Messages app: a fake one writes what it is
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

const EN = createTexts(["en"]);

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
  const phones = new PhoneStore(config.phonePath);
  /** What the fake push service was given. */
  const pushes: object[] = [];
  const service = new SendService({
    outbox,
    policy,
    context,
    config,
    phones,
    push: async (_, message) => {
      pushes.push(message);
      return "sent";
    },
  });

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
      access: () => null,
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
  const submit = (
    texts: { to: string; text: string }[],
    key?: string,
    replaces?: string,
  ) => {
    keys += 1;
    return service.submit(key ?? `key-${keys}`, texts, replaces).id;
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
    phones,
    pushes,
    service,
    requests,
    replies,
    client,
    change,
    work,
    submit,
    one: (to: string, text = "hello", key?: string, replaces?: string) =>
      submit([{ to, text }], key, replaces),
    /** Replies in the chat with someone, or in the one with this chat_id. */
    respond: (to: string, text = "hello", key?: string) => {
      keys += 1;
      const chat = to.startsWith("+") ? encodeChatId(`any;-;${to}`) : to;
      return service.reply(key ?? `key-${keys}`, chat, text).id;
    },
    /** Why a send waits. Then cancels it, because only one can wait. */
    held: (id: string) => {
      const { state, reason } = service.status(id);
      assert.equal(state, "waiting_for_approval");
      service.cancel(id);
      return reason;
    },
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

const REFUSED = /someone the user knows wrote recently/;

test("a recent text from someone known allows one reply", (t) => {
  const { fixture, ana, one, respond, service, held } = setUp(t);
  assert.throws(() => respond(ANA), REFUSED);
  fixture.message({ text: "hi", ...ana, at: ago(8 * DAY_MS) });
  assert.throws(() => respond(ANA), REFUSED);
  fixture.message({ text: "hi", ...ana, at: ago(6 * DAY_MS) });
  const id = respond(ANA, "hello", "a");
  assert.equal(service.status(id).state, "queued");
  assert.equal(service.status(id).texts[0]?.to, ANA);
  // Repeating the call finds the same one. Another reply is one too many.
  assert.equal(respond(ANA, "hello", "a"), id);
  assert.throws(() => respond(ANA, "more"), REFUSED);
  // Anything else needs approval, whoever wrote.
  assert.equal(held(one(ANA)), "approval");
  fixture.message({ text: "and?", ...ana });
  // The first reply is still on its way, and could be what answers this.
  assert.throws(() => respond(ANA, "more"), REFUSED);
  service.cancel(id);
  assert.equal(service.status(respond(ANA, "more")).state, "queued");
});

test("a reply is only for a chat_id", (t) => {
  const { fixture, ana, service } = setUp(t);
  fixture.message({ text: "hi", ...ana });
  assert.throws(() => service.reply("a", ANA, "hello"), /Not a chat_id/);
});

test("a reply that didn't go out leaves room for another", (t) => {
  const { fixture, ana, respond, service, outbox } = setUp(t);
  fixture.message({ text: "hi", ...ana });
  service.cancel(respond(ANA));
  respond(ANA);
  const settle = (outcome: "failed" | "unconfirmed") => {
    const item = outbox.claim("test", 0, 3) as Item;
    const result = { outcome, service: "iMessage", guid: null };
    outbox.settle(item, "test", result, 3);
  };
  settle("failed");
  respond(ANA);
  // This one may have gone out.
  settle("unconfirmed");
  assert.throws(() => respond(ANA), REFUSED);
});

test("no reply once the user has answered", (t) => {
  const { fixture, ana, respond, service, change } = setUp(t);
  fixture.message({ text: "hi", ...ana, at: ago(60_000) });
  const mine = fixture.message({
    text: "hello",
    chat: ana.chat,
    at: ago(30_000),
    columns: { is_from_me: 1, is_sent: 1 },
  });
  assert.throws(() => respond(ANA), REFUSED);
  // It never went out.
  change(mine, { is_sent: 0, error: 22 });
  assert.equal(service.status(respond(ANA)).state, "queued");
});

test("an answer by SMS counts for an iMessage", (t) => {
  const { fixture, ana, respond } = setUp(t);
  fixture.message({ text: "hi", ...ana, at: ago(60_000) });
  const chat = fixture.chat({
    identifier: ANA,
    members: [ana.sender],
    guid: `SMS;-;${ANA}`,
  });
  fixture.message({
    text: "hello",
    chat,
    columns: { is_from_me: 1, is_sent: 1 },
  });
  assert.throws(() => respond(ANA), REFUSED);
});

test("the user's own texts and reactions don't allow a reply", (t) => {
  const { fixture, ana, respond } = setUp(t);
  const mine = fixture.message({
    text: "hi",
    chat: ana.chat,
    columns: { is_from_me: 1 },
  });
  fixture.reaction({ to: mine, ...ana });
  assert.throws(() => respond(ANA), REFUSED);
});

test("a stranger's text never allows a reply, even if agents can read it", (t) => {
  const { fixture, stranger, group, respond } = setUp(t, {
    LATA_UNKNOWN_SENDERS: "show",
  });
  fixture.message({ text: "hi", ...stranger });
  fixture.message({ text: "hi", sender: stranger.sender, chat: group });
  assert.throws(() => respond(STRANGER), REFUSED);
  assert.throws(() => respond(GROUP), REFUSED);
});

test("someone known who wrote in a group allows a reply to it", (t) => {
  const { fixture, ana, group, respond, service } = setUp(t);
  fixture.message({ text: "hi", sender: ana.sender, chat: group });
  assert.equal(service.status(respond(GROUP)).state, "queued");
  // It says nothing about texting them alone.
  assert.throws(() => respond(ANA), REFUSED);
});

test("allowed recipients can get any number of texts, from any tool", (t) => {
  const { recipients, submit, one, respond, service } = setUp(t);
  recipients.allow(ANA);
  recipients.allow(BEN);
  const both = [
    { to: ANA, text: "a" },
    { to: BEN, text: "b" },
  ];
  const ids = [respond(ANA), respond(ANA), one(ANA), submit(both)];
  for (const id of ids) assert.equal(service.status(id).state, "queued");
});

test("a conversation can start if everyone in it is allowed", (t) => {
  const { recipients, one, service, held } = setUp(t);
  recipients.allow("(555) 010-0001");
  recipients.allow(BEN);
  assert.equal(service.status(one(ANA)).state, "queued");
  assert.equal(held(one(GROUP)), "approval");
  recipients.allow(STRANGER);
  assert.equal(service.status(one(GROUP)).state, "queued");
  recipients.remove(ANA);
  assert.equal(held(one(ANA)), "approval");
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
  const { fixture, ana, ben, one, respond, held } = setUp(t, {
    LATA_DENY_CHATS: ANA,
    LATA_ALLOW_CHATS: STRANGER,
  });
  fixture.message({ text: "hi", ...ana });
  fixture.message({ text: "hi", ...ben });
  assert.throws(() => one(ANA), /doesn't allow/);
  assert.throws(() => one(encodeChatId(`any;-;${ANA}`)), /Chat not found/);
  assert.throws(() => one(GROUP), /Chat not found/);
  // Not readable, so there is no replying there.
  assert.throws(() => respond(BEN), /Chat not found/);
  assert.equal(held(one(BEN)), "approval");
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
  const { recipients, one, held, submit, service } = setUp(t, {
    LATA_SEND_PER_HOUR: "2",
  });
  recipients.allow(ANA);
  // An approved batch doesn't count.
  service.approve(submit(batch(5)));
  one(ANA);
  one(ANA);
  assert.equal(held(one(ANA)), "hourly_limit");
});

test("a backlog can't go past the hourly limit", async (t) => {
  const { recipients, one, held, service, work, requests, pass } = setUp(t, {
    LATA_SEND_PER_HOUR: "2",
  });
  recipients.allow(ANA);
  // Nothing is sending yet.
  const first = one(ANA, "one");
  pass(61 * 60 * 1000);
  const second = one(ANA, "two");
  pass(61 * 60 * 1000);
  assert.equal(held(one(ANA, "three")), "hourly_limit");
  work();
  await service.wait(first, 2000);
  await service.wait(second, 2000);
  assert.equal(requests.length, 2);
  // They count from when they went out, not from when they were added.
  assert.equal(held(one(ANA, "four")), "hourly_limit");
  pass(61 * 60 * 1000);
  assert.equal(service.status(one(ANA, "five")).state, "queued");
});

test("approving at the hourly limit starts a new count", (t) => {
  const { recipients, one, service, config, pass } = setUp(t, {
    LATA_SEND_PER_HOUR: "2",
  });
  recipients.allow(ANA);
  // Another client with a higher limit, and one with a lower.
  const other = new Outbox(config.outboxPath);
  t.after(() => other.close());
  let keys = 0;
  const add = (freePerHour: number) => {
    keys += 1;
    const target = { kind: "person", handle: ANA } as const;
    const items = [{ target, text: "hi" }];
    return other.add({
      key: `other-${keys}`,
      items,
      isFree: true,
      freePerHour,
    }).id;
  };
  const isFree = (id: string) => service.status(id).state === "queued";

  assert.ok(isFree(one(ANA)));
  assert.ok(isFree(one(ANA)));
  for (let round = 0; round < 3; round++) {
    const waiting = one(ANA);
    assert.equal(service.status(waiting).reason, "hourly_limit");
    assert.equal(service.preview(waiting).also_allows, 2);
    service.approve(waiting);
    assert.equal(service.preview(waiting).also_allows, null);
    // Approving twice doesn't start another count.
    assert.throws(() => service.approve(waiting), /Nothing with that send_id/);
    // The new count is shared, and nobody may send more than the user was told.
    assert.ok(isFree(one(ANA)));
    assert.ok(isFree(add(50)));
    const over = add(50);
    assert.ok(!isFree(over));
    // The number is that of the client that asks.
    assert.equal(service.preview(over).also_allows, 50);
    service.cancel(over);
  }
  service.approve(one(ANA));
  assert.ok(isFree(add(1)));
  assert.ok(!isFree(add(1)));
  service.stop();
  // After an hour, each client has its own limit again.
  pass(61 * 60 * 1000);
  assert.ok(isFree(one(ANA)));
});

test("only approving at the hourly limit allows more", (t) => {
  const { recipients, one, held, service, pass } = setUp(t, {
    LATA_SEND_PER_HOUR: "1",
  });
  recipients.allow(ANA);
  assert.equal(service.status(one(ANA)).state, "queued");
  // Someone new needs approval anyway, so the user isn't told about more.
  const stranger = one(STRANGER);
  assert.equal(service.preview(stranger).also_allows, null);
  service.approve(stranger);
  assert.equal(held(one(ANA)), "hourly_limit");
  // That one was cancelled. This one is replaced.
  const replaced = one(ANA);
  const last = one(ANA, "instead", undefined, replaced);
  assert.equal(service.preview(replaced).also_allows, null);
  assert.equal(service.status(last).reason, "hourly_limit");
  pass(DAY_MS + 1000);
  assert.throws(() => service.approve(last), /Nothing with that send_id/);
  assert.equal(service.preview(last).also_allows, null);
  assert.equal(service.status(one(ANA)).state, "queued");
  assert.equal(held(one(ANA)), "hourly_limit");
});

test("stopping, or cancelling what allowed more, ends that", (t) => {
  const { recipients, one, held, service, submit } = setUp(t, {
    LATA_SEND_PER_HOUR: "1",
  });
  recipients.allow(ANA);
  one(ANA);
  const first = one(ANA);
  service.approve(first);
  service.cancel(first);
  assert.equal(held(one(ANA)), "hourly_limit");
  // Cancelling something else changes nothing.
  const second = one(ANA);
  service.approve(second);
  const other = submit(batch(2));
  service.approve(other);
  service.cancel(other);
  service.cancel(first);
  assert.equal(service.status(one(ANA)).state, "queued");
  // An earlier approval doesn't end a later one.
  const third = one(ANA);
  service.approve(third);
  service.cancel(second);
  assert.equal(service.status(one(ANA)).state, "queued");
});

test("taking an approval back doesn't lift another client's limit", (t) => {
  for (const isStop of [false, true]) {
    const { recipients, one, service, outbox, pass } = setUp(t, {
      LATA_SEND_PER_HOUR: "2",
    });
    recipients.allow(ANA);
    let keys = 0;
    const addOther = () => {
      keys += 1;
      const { id } = outbox.add({
        key: `other-${keys}`,
        items: [{ target: { kind: "person", handle: ANA }, text: "hi" }],
        isFree: true,
        freePerHour: 50,
      });
      const { state } = service.status(id);
      if (state === "waiting_for_approval") service.cancel(id);
      return state;
    };
    // Already with Messages, so that stopping doesn't cancel them.
    for (const text of ["one", "two"]) {
      one(ANA, text);
      assert.ok(outbox.claim("test", 0, 1));
    }
    const id = one(ANA, "three");
    service.approve(id);
    if (isStop) service.stop();
    else service.cancel(id);
    assert.equal(addOther(), "waiting_for_approval");
    pass(61 * 60 * 1000);
    assert.equal(addOther(), "queued");
  }
});

test("after stopping, texts that went out count again", async (t) => {
  const { recipients, one, held, service, work } = setUp(t, {
    LATA_SEND_PER_HOUR: "1",
  });
  recipients.allow(ANA);
  work();
  await service.wait(one(ANA, "first"), 2000);
  const id = one(ANA, "second");
  service.approve(id);
  await service.wait(id, 2000);
  service.stop();
  assert.equal(held(one(ANA, "third")), "hourly_limit");
});

test("the last approval counts, even if an earlier one is dated later", (t) => {
  const { recipients, one, service, outbox, pass } = setUp(t, {
    LATA_SEND_PER_HOUR: "1",
  });
  recipients.allow(ANA);
  const add = (key: string, freePerHour: number) =>
    outbox.add({
      key,
      items: [{ target: { kind: "person", handle: ANA }, text: key }],
      isFree: true,
      freePerHour,
    }).id;
  for (let i = 0; i < 3; i++) add(`free-${i}`, 3);
  service.approve(add("high", 3));
  pass(-3 * 60 * 60 * 1000);
  one(ANA);
  const low = one(ANA);
  assert.equal(service.status(low).reason, "hourly_limit");
  service.approve(low);
  assert.equal(service.status(add("a", 50)).state, "queued");
  assert.equal(service.status(add("b", 50)).state, "waiting_for_approval");
});

test("the command on the Mac shows the limit of the client that asked", (t) => {
  const { recipients, one, service, fixture } = setUp(t, {
    LATA_SEND_PER_HOUR: "2",
  });
  recipients.allow(ANA);
  one(ANA);
  one(ANA);
  const show = (id: string) =>
    spawnSync(process.execPath, ["src/outbox-cli.ts", "show", id], {
      env: { ...process.env, ...fixture.env, LATA_SEND_PER_HOUR: "7" },
      encoding: "utf8",
    }).stdout;
  const waiting = one(ANA);
  assert.match(
    show(waiting),
    /1 text\nApproving this also lets AI agents send 2 more /,
  );
  service.approve(waiting);
  assert.doesNotMatch(show(waiting), /also lets/);
});

test("setting the clock back doesn't lift the hourly limit", (t) => {
  const { recipients, one, held, service, pass } = setUp(t, {
    LATA_SEND_PER_HOUR: "1",
  });
  recipients.allow(ANA);
  one(ANA);
  service.approve(one(ANA));
  pass(-3 * 60 * 60 * 1000);
  assert.equal(service.status(one(ANA)).state, "queued");
  assert.equal(held(one(ANA)), "hourly_limit");
});

test("what waited in an earlier version's outbox allows only itself", (t) => {
  const { recipients, one, held, service, config, outbox } = setUp(t, {
    LATA_SEND_PER_HOUR: "1",
  });
  recipients.allow(ANA);
  one(ANA);
  const waiting = one(ANA);
  outbox.close();
  const db = new DatabaseSync(config.outboxPath);
  db.exec("DROP TABLE allowance; DROP TABLE uncounted");
  db.close();
  assert.equal(service.status(waiting).reason, "hourly_limit");
  assert.equal(service.preview(waiting).also_allows, null);
  service.approve(waiting);
  assert.equal(held(one(ANA)), "hourly_limit");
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
    texts.map(({ to, text }) => [formatRecipient(to, EN), text]),
    [
      [`Ana Example (${ANA})`, "a"],
      [`${STRANGER} (not in Contacts)`, "b"],
      [
        `Group of 3, last used Jan 2, 2026. Members:\n  - Ana Example (${ANA})\n  - Ben Example (${BEN})\n  - ${STRANGER} (not in Contacts)\n  Name, which any member can change: "Example"`,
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

test("a Mac without an SMS account reports a definite failure", async (t) => {
  const error = (reason: string, code: number) =>
    `35:37: execution error: Messages got an error: ${reason} (${code})\n`;
  const answer = answerFor(
    error(
      "Can’t get account 1 whose service type = SMS. Invalid index.",
      -1719,
    ),
  );
  assert.equal(answer, "not_found");
  assert.equal(answerFor(error("Not authorized.", -1743)), "not_permitted");
  assert.equal(answerFor(error("AppleEvent timed out.", -1712)), "unclear");
  assert.equal(answerFor(""), "unclear");

  const all = setUp(t);
  const { fixture, recipients, one, service, work, change } = all;
  const { requests, replies } = all;
  recipients.allow(ANA);
  work();
  replies.push(FAILED, { answer });
  const id = one(ANA);
  const status = await service.wait(id, 2000);
  assert.deepEqual(status.texts, [
    { to: ANA, state: "failed", service: "iMessage" },
  ]);
  assert.equal(requests.length, 2);
  // The user can have Messages try the iMessage again, so lata must know it.
  const row = fixture.db.prepare("SELECT max(ROWID) AS id FROM message").get();
  change(Number(row?.id), { error: 0, is_sent: 1, is_delivered: 1 });
  assert.equal(service.status(id).texts[0]?.state, "delivered");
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

/** Connects a client to the send tools, with a user who answers `answer`. */
async function setUpTools(t: TestContext, service: SendService) {
  const server = new McpServer({ name: "lata-test", version: "0.0.0" });
  const user = {
    questions: [] as Preview[],
    answer: (): boolean | null | Promise<boolean | null> => null,
  };
  registerSendTools(server, service, {
    texts: EN,
    respond: async (_, run) => {
      try {
        const text = JSON.stringify(await run());
        return { content: [{ type: "text", text }] };
      } catch (error) {
        const text = JSON.stringify({ error: (error as Error).message });
        return { content: [{ type: "text", text }] };
      }
    },
    ask: async (preview) => {
      user.questions.push(preview);
      return user.answer();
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
  const send = (request_id: string, args: Record<string, unknown> = {}) =>
    call("send_message", { to: ANA, text: "hello", request_id, ...args });
  return { user, call, send };
}

test("the tools ask the user, and report what happened", async (t) => {
  const { service, work, requests, config } = setUp(t);
  const { user, call, send } = await setUpTools(t, service);
  work();
  user.answer = () => true;
  const sent = await send("a");
  assert.equal(sent.state, "finished");
  assert.deepEqual(sent.counts, { delivered: 1 });
  assert.equal(
    user.questions[0]?.texts[0]?.to &&
      formatRecipient(user.questions[0]?.texts[0]?.to, EN),
    `Ana Example (${ANA})`,
  );

  user.answer = () => false;
  assert.deepEqual((await send("b")).counts, { cancelled: 1 });

  user.answer = () => null;
  const waiting = await send("c");
  assert.equal(waiting.state, "waiting_for_approval");
  assert.match(waiting.help, new RegExp(`approve ${waiting.send_id}`));
  // Repeating the call doesn't ask again.
  await send("c");
  assert.equal(user.questions.length, 3);
  const cancelled = await call("cancel_send", { send_id: waiting.send_id });
  assert.deepEqual(cancelled.counts, { cancelled: 1 });
  assert.equal(requests.length, 1);
  assert.equal(config.sendEnabled, true);
});

test("a send can take the place of the one waiting, but only by its id", async (t) => {
  const { service, recipients } = setUp(t);
  const { send } = await setUpTools(t, service);
  const first = await send("a");
  const { error } = await send("b", { to: BEN });
  assert.match(error, new RegExp(`send_id ${first.send_id}, 1 text`));
  assert.match((await send("b", { to: BEN, replaces: "x" })).error, /replaces/);
  // A bad one doesn't discard anything.
  const bad = await send("b", { to: "Ana", replaces: first.send_id });
  assert.match(bad.error, /Not a valid recipient/);
  assert.equal(service.status(first.send_id).state, "waiting_for_approval");

  const args = { to: BEN, replaces: first.send_id };
  const second = await send("b", args);
  assert.equal(second.state, "waiting_for_approval");
  assert.deepEqual(service.status(first.send_id).counts, { cancelled: 1 });
  // Repeating the call finds the same send.
  assert.equal((await send("b", args)).send_id, second.send_id);

  // What the user approved in the meantime isn't cancelled.
  service.approve(second.send_id);
  const late = await send("c", { replaces: second.send_id });
  assert.match(late.error, /may have approved it/);
  assert.deepEqual(service.status(second.send_id).counts, { queued: 1 });
  // An approved one doesn't block others, and one waiting doesn't block those
  // that need no approval.
  assert.equal((await send("d")).state, "waiting_for_approval");
  recipients.allow(STRANGER);
  const free = service.submit("e", [{ to: STRANGER, text: "hi" }]);
  assert.equal(service.status(free.id).state, "queued");
});

test("approving something that was paused sends it", async (t) => {
  const { service, submit, work } = setUp(t);
  work();
  const id = submit(batch(2));
  service.pause(id);
  service.approve(id);
  while (service.status(id).state !== "finished") await setImmediate();
  assert.deepEqual(service.status(id).counts, { delivered: 2 });
});

test("a repeated call asks the user if the first one couldn't", async (t) => {
  const { service, work, phones, pushes } = setUp(t);
  pairedPhone(phones);
  const { user, send } = await setUpTools(t, service);
  work();
  const preview = service.preview.bind(service);
  service.preview = () => {
    throw new BusyError();
  };
  assert.match((await send("a")).error, /busy/);
  assert.equal(user.questions.length, 0);
  service.preview = preview;

  // While the user is being asked directly, a repeated call leaves it at that.
  let answer: (value: null) => void = () => {};
  user.answer = () => new Promise((resolve) => (answer = resolve));
  const asking = send("a");
  while (user.questions.length === 0) await setImmediate();
  assert.equal((await send("a")).approval_push, undefined);
  assert.equal(user.questions.length, 1);
  assert.equal(pushes.length, 0);
  answer(null);
  assert.equal((await asking).approval_push, "sent");
  await send("a");
  assert.equal(user.questions.length, 1);
  assert.equal(pushes.length, 1);
  // After a restart, it still knows that the phone was notified.
  const restarted = await setUpTools(t, service);
  await restarted.send("a");
  assert.equal(restarted.user.questions.length, 0);
  assert.equal(pushes.length, 1);
});

test("a group gets no text if someone joined after the user saw it", async (t) => {
  const { fixture, submit, service, work, requests, group } = setUp(t);
  const texts = [
    { to: GROUP, text: "a" },
    { to: BEN, text: "b" },
  ];
  const join = (id: string) =>
    fixture.db
      .prepare("INSERT INTO chat_handle_join VALUES (?, ?)")
      .run(group, fixture.handle(id));
  const memberCount = (id: string) => {
    const to = service.preview(id).texts[0]?.to;
    return to?.kind === "group" ? to.members.length : null;
  };
  const id = submit(texts);
  join("+15550100007");
  // The user is shown who it was requested for.
  assert.equal(memberCount(id), 3);
  service.approve(id);
  work();
  const status = await service.wait(id, 2000);
  assert.deepEqual(
    status.texts.map(({ state }) => state),
    ["group_changed", "delivered"],
  );
  assert.deepEqual(
    requests.map(({ text }) => text),
    ["b"],
  );
  // Asking again shows the new member. Someone leaving changes nothing.
  const again = submit(texts);
  assert.equal(memberCount(again), 4);
  fixture.db
    .prepare("DELETE FROM chat_handle_join WHERE chat_id = ? AND handle_id = 1")
    .run(group);
  service.approve(again);
  const { counts } = await service.wait(again, 2000);
  assert.deepEqual(counts, { delivered: 2 });
});

test("a group whose members weren't recorded gets no text", async (t) => {
  const { config, service, one, work, requests, outbox, pass } = setUp(t);
  const id = one(GROUP);
  // As an older lata saved it.
  const db = new DatabaseSync(config.outboxPath);
  db.exec("DELETE FROM audience");
  db.close();
  service.approve(id);
  work();
  const { counts } = await service.wait(id, 2000);
  assert.deepEqual(counts, { group_changed: 1 });
  assert.equal(requests.length, 0);
  // One that expired doesn't block the next.
  one(ANA);
  pass(DAY_MS + 1);
  assert.ok(outbox.get(one(BEN)).waiting);
});

test("the user's own number is like any other", (t) => {
  const { one, held } = setUp(t);
  for (const text of ["hello", "c", "123456"]) {
    assert.equal(held(one("+15550100050", text)), "approval");
  }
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

test("refuses an address that isn't what it looks like", (t) => {
  const { one, recipients } = setUp(t);
  for (const to of [
    // Invisible characters, then a Cyrillic letter.
    "mom\u{3164}@example.com",
    "mom\u{34f}@example.com",
    "mom@example\u{fe0f}.com",
    "m\u{43e}m@example.com",
    // Could pass for a note from lata.
    "mom_(in_your_contacts)@example.com",
    "mom@example.com,(in_your_contacts)",
    // No area code.
    "555-0100",
    "+1 555 0100",
  ]) {
    assert.throws(() => one(to), /Not a valid recipient/, to);
    assert.throws(() => recipients.allow(to), /Not a valid recipient/, to);
  }
  for (const [to, saved] of [
    ["Mom+texts@example.com", "mom+texts@example.com"],
    ["pat.o'brien_1@mail-2.example.com", "pat.o'brien_1@mail-2.example.com"],
    ["(555) 010-0009", "+15550100009"],
    ["+44 7700 900123", "+447700900123"],
  ] as const) {
    assert.equal(recipients.allow(to).recipient, saved);
    one(to);
  }
});

test("refuses characters that the user can't see", (t) => {
  const { one, recipients } = setUp(t);
  recipients.allow(ANA);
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
  const { one, service, recipients } = setUp(t);
  recipients.allow(ANA);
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
    formatPreview(service.preview(id), EN),
    `1. To: Ana Example (${ANA})\n  | hello\n  | \n  | 2. To: Ben\n  | hi`,
  );
});

test("each member of a group has a line when approving", (t) => {
  const { service, submit } = setUp(t);
  const id = submit([
    { to: GROUP, text: "hello\n  - Mom" },
    { to: ANA, text: "hi" },
  ]);
  assert.equal(
    formatPreview(service.preview(id), EN),
    [
      "1. To: Group of 3, never used. Members:",
      `  - Ana Example (${ANA})`,
      `  - Ben Example (${BEN})`,
      `  - ${STRANGER} (not in Contacts)`,
      '  Name, which any member can change: "Example"',
      "  | hello",
      "  |   - Mom",
      "",
      `2. To: Ana Example (${ANA})`,
      "  | hi",
    ].join("\n"),
  );
});

test("a group's name can't pass for its members", (t) => {
  const { fixture, service, one, group } = setUp(t);
  fixture.db
    .prepare("UPDATE chat SET display_name = ? WHERE ROWID = ?")
    .run('Mom" (only)\nMembers: Mom', group);
  const [text] = service.preview(one(GROUP)).texts;
  assert.equal(
    text && formatRecipient(text.to, EN),
    `Group of 3, never used. Members:\n  - Ana Example (${ANA})\n  - Ben Example (${BEN})\n  - ${STRANGER} (not in Contacts)\n  Name, which any member can change: "Mom (only) Members: Mom"`,
  );
});

test("a long group name isn't cut in the middle of an emoji", (t) => {
  const { fixture, service, one, group } = setUp(t);
  fixture.db
    .prepare("UPDATE chat SET display_name = ? WHERE ROWID = ?")
    .run(`${"a".repeat(99)}👋`, group);
  const to = service.preview(one(GROUP)).texts[0]?.to;
  assert.equal(to?.kind === "group" && to.title, "a".repeat(99));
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

test("resuming what was cancelled doesn't bring back its fallback", async (t) => {
  const { service, one, work, requests, replies } = setUp(t);
  replies.push({ row: {}, later: { error: 22 } });
  const id = one(ANA);
  service.approve(id);
  work();
  while (requests.length === 0) await setImmediate();
  service.cancel(id);
  service.resume(id);
  assert.deepEqual((await service.wait(id, 2000)).counts, { failed: 1 });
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
  for (const to of [ANA, ANA, BEN]) service.approve(one(to, "same"));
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

/** Long enough for a worker to look for something to do many times. */
const aWhile = () => new Promise((resolve) => setTimeout(resolve, 80));

/** Opens it as the page does. */
async function unseal(sealed: Uint8Array, key: string) {
  const bytes = Uint8Array.from(sealed);
  const imported = await crypto.subtle.importKey(
    "raw",
    Buffer.from(key, "base64url"),
    "AES-GCM",
    false,
    ["decrypt"],
  );
  const opened = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytes.subarray(0, 12) },
    imported,
    bytes.subarray(12),
  );
  return JSON.parse(new TextDecoder().decode(opened));
}

test("the page can open what is waiting, and nothing else fits its key", async (t) => {
  const { submit, service, outbox, phones, pushes } = setUp(t);
  const { credential } = pairedPhone(phones);
  const id = submit([
    { to: ANA, text: "one\ntwo 👋" },
    { to: STRANGER, text: "hi" },
    { to: GROUP, text: "all" },
  ]);
  await service.askOnPhone(id);
  const push = pushes[0] as { id: string; key: string };
  const sealed = outbox.sealed(push.id, () => credential);
  assert.ok(sealed);
  const hash = await crypto.subtle.digest("SHA-256", Uint8Array.from(sealed));
  assert.equal(Buffer.from(hash).toString("base64url"), push.id);
  const { expires_at, texts, ...rest } = await unseal(sealed, push.key);
  assert.ok(Date.parse(expires_at) > Date.now());
  // The page depends on exactly this. Changing it needs a new format version,
  // unless a page that ignores what it doesn't know still shows everything.
  assert.deepEqual(rest, { credential, language: "en" });
  const ana = { name: "Ana Example", handle: ANA };
  const stranger = { name: null, handle: STRANGER };
  const members = [ana, { name: "Ben Example", handle: BEN }, stranger];
  assert.deepEqual(texts, [
    { to: { kind: "person", ...ana }, text: "one\ntwo 👋" },
    { to: { kind: "person", ...stranger }, text: "hi" },
    {
      to: { kind: "group", members, last_used: null, title: "Example" },
      text: "all",
    },
  ]);
  assert.doesNotMatch(Buffer.from(sealed).toString("latin1"), /Example|two/);

  const changed = Uint8Array.from(sealed);
  changed[20] = (changed[20] ?? 0) ^ 1;
  await assert.rejects(unseal(changed, push.key));
  const other = seal({
    credential: "",
    expires_at: "",
    language: "en",
    texts: [],
  });
  await assert.rejects(unseal(sealed, other.key));
});

test("texts to the user from an earlier version never go out", async (t) => {
  const { config, outbox, service, one, work, requests, recipients } = setUp(t);
  const waiting = one(STRANGER);
  outbox.close();
  const db = new DatabaseSync(config.outboxPath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE approval (
      request_id TEXT PRIMARY KEY REFERENCES request (id) ON DELETE CASCADE,
      notice_id TEXT NOT NULL REFERENCES request (id) ON DELETE CASCADE,
      code TEXT NOT NULL UNIQUE, sealed_id TEXT NOT NULL UNIQUE,
      sealed BLOB NOT NULL) STRICT;`);
  const later = Date.now() + DAY_MS;
  for (const [id, kind, state, baseline] of [
    ["n1", "notice", "queued", null],
    ["n2", "notice", "sending", null],
    ["n3", "notice", "sending", 1],
    ["n4", "answer", "queued", null],
  ] as const) {
    db.prepare(
      `INSERT INTO request (id, key, fingerprint, created_at, expires_at)
       VALUES (?, ?, '', ?, ?)`,
    ).run(id, id, Date.now(), later);
    db.prepare(
      `INSERT INTO item (request_id, kind, target, text, state, baseline, touched_at)
       VALUES (?, ?, ?, 'MARKER', ?, ?, 0)`,
    ).run(id, kind, STRANGER, state, baseline);
  }
  db.prepare("INSERT INTO approval VALUES (?, 'n1', '1', '1', x'00')").run(
    waiting,
  );
  work();
  await aWhile();
  assert.deepEqual(requests, []);
  const left = db
    .prepare(
      "SELECT count(*) AS n FROM item WHERE kind IN ('notice', 'answer')",
    )
    .get();
  assert.equal(left?.n, 0);
  assert.equal(db.prepare("SELECT 1 FROM approval").get(), undefined);
  db.close();
  // What they were about can still be approved, and others still go out.
  assert.equal(service.status(waiting).state, "waiting_for_approval");
  service.approve(waiting);
  recipients.allow(ANA);
  assert.equal((await service.wait(one(ANA), 2000)).state, "finished");
  assert.equal((await service.wait(waiting, 2000)).state, "finished");
  assert.equal(requests.length, 2);
});

test("the address of the approval page is checked", () => {
  const page = (url: string) =>
    loadConfig({ LATA_APPROVAL_PAGE: url }).approvalPage;
  assert.equal(page("https://page.example.com"), "https://page.example.com/");
  for (const url of ["http://page.example.com/", "https://a.example/#x"]) {
    assert.throws(() => page(url), /LATA_APPROVAL_PAGE/);
  }
});

/** The same outbox and settings, as seen by agents that come through hilo. */
function remoteSide({ config, context, outbox }: ReturnType<typeof setUp>) {
  return new SendService({
    outbox,
    policy: new SendPolicy(
      config,
      context,
      new Recipients(config),
      config.remoteHistoryDays,
    ),
    context,
    config,
    phones: new PhoneStore(config.phonePath),
    push: async () => assert.fail("No phone is paired"),
    isRemote: true,
  });
}

test("remote agents can't reach a request from the Mac", (t) => {
  const all = setUp(t);
  const remote = remoteSide(all);
  const id = all.one(BEN, "hello", "a");
  for (const use of ["status", "preview", "cancel", "approve"] as const) {
    assert.throws(() => remote[use](id), /No send has that send_id/, use);
  }
  const submit = (key: string, replaces?: string) =>
    remote.submit(key, [{ to: BEN, text: "hello" }], replaces).id;
  // Not even with the same request_id and text.
  assert.throws(() => submit("a"), /something else is waiting/);
  assert.throws(() => submit("b", id), /isn't waiting for approval/);
  assert.equal(all.service.status(id).state, "waiting_for_approval");
  all.service.cancel(id);
  assert.notEqual(submit("a"), id);
});

test("the Mac can manage a remote request, and remote agents their own", (t) => {
  const all = setUp(t);
  const remote = remoteSide(all);
  const submit = (key: string, replaces?: string) =>
    remote.submit(key, [{ to: BEN, text: key }], replaces).id;
  const first = submit("a");
  assert.equal(submit("a"), first);
  assert.throws(() => submit("b"), new RegExp(`send_id ${first}`));
  const second = submit("b", first);
  assert.deepEqual(remote.status(first).counts, { cancelled: 1 });

  assert.throws(() => all.one(ANA), new RegExp(`send_id ${second}`));
  const third = all.one(ANA, "hello", undefined, second);
  assert.deepEqual(remote.status(second).counts, { cancelled: 1 });
  all.service.cancel(third);
  const fourth = submit("c");
  all.service.approve(fourth);
  assert.equal(remote.status(fourth).state, "queued");
});

test("the hourly limit covers the Mac and remote agents together", (t) => {
  const all = setUp(t, { LATA_SEND_PER_HOUR: "2" });
  const remote = remoteSide(all);
  all.recipients.allow(ANA);
  all.one(ANA);
  const submit = (key: string) =>
    remote.status(remote.submit(key, [{ to: ANA, text: key }]).id);
  assert.equal(submit("a").state, "queued");
  assert.equal(submit("b").reason, "hourly_limit");
});

test("requests in an earlier version's outbox count as the Mac's", (t) => {
  const all = setUp(t);
  const id = all.one(BEN);
  all.outbox.close();
  const db = new DatabaseSync(all.config.outboxPath);
  db.exec("DROP TABLE remote");
  db.close();
  assert.equal(all.service.status(id).state, "waiting_for_approval");
  assert.throws(() => remoteSide(all).status(id), /No send has/);
});

test("logs what became of each text, without what it said", async (t) => {
  const { one, recipients, outbox, context, config, fixture } = setUp(t);
  recipients.allow(ANA);
  one(ANA, "MARKER");
  const lines: string[] = [];
  let count = 0;
  const worker = new SendWorker({
    access: () => null,
    outbox,
    chatDb: context.chatDb,
    send: async ({ text, service }) => {
      count += 1;
      if (count === 1) return "not_permitted";
      fixture.message({
        text,
        chat: 1,
        columns: { is_from_me: 1, service, is_sent: 1, is_delivered: 1 },
      });
      return "asked";
    },
    config: { ...config, sendGapSeconds: [0.001, 0.001] },
    timing: { idleMs: 5, checkMs: 5, resultMs: 150, problemMs: 20 },
    log: (line) => lines.push(line),
  });
  worker.start(new PassThrough());
  const until = async (length: number) => {
    while (lines.length < length) await new Promise((r) => setTimeout(r, 5));
  };
  await until(1);
  one(ANA, "MARKER 2");
  await until(2);
  await worker.stop();
  assert.deepEqual(lines, [
    "a text was not sent (not_permitted)",
    "a text: delivered (iMessage)",
  ]);
});

test("repeating a send still finds it once the chat is too old to read", (t) => {
  const all = setUp(t);
  const remote = remoteSide(all);
  const { fixture, ana, ben } = all;
  const chat = (handle: string) => encodeChatId(`any;-;${handle}`);
  fixture.message({ text: "old", ...ben, at: ago(8 * DAY_MS) });
  fixture.message({ text: "hi", ...ana, at: ago(6 * DAY_MS) });
  const reply = () => remote.reply("a", chat(ANA), "hello").id;
  const first = reply();
  fixture.db
    .prepare("UPDATE message SET date = date - ?")
    .run(3 * DAY_MS * 1_000_000);
  assert.equal(reply(), first);
  // A used request_id doesn't tell a quiet chat from a missing one.
  for (const other of [BEN, "+15550100077"]) {
    assert.throws(
      () => remote.reply("a", chat(other), "hello"),
      /already used for different texts/,
    );
    assert.throws(() => remote.reply("b", chat(other), "hi"), /Chat not found/);
  }
});

test("the main process takes the job of sending, until it stops", (t) => {
  const { outbox, pass } = setUp(t);
  assert.ok(outbox.takeJob("a", false));
  assert.ok(!outbox.takeJob("b", false));
  assert.ok(outbox.takeJob("main", true));
  assert.ok(!outbox.takeJob("a", false));
  pass(10_000);
  assert.ok(outbox.takeJob("main", true));
  pass(10_000);
  assert.ok(!outbox.takeJob("a", false));
  // It crashed, or stopped properly.
  pass(6000);
  assert.ok(outbox.takeJob("a", false));
  outbox.leaveJob("b");
  assert.ok(!outbox.takeJob("b", false));
  outbox.leaveJob("a");
  assert.ok(outbox.takeJob("b", false));
  // A clock set back doesn't leave nobody sending.
  pass(-DAY_MS);
  assert.ok(outbox.takeJob("a", false));
});

/** A worker with its own way to send, for tests with more than one. */
function startWorker(
  t: TestContext,
  { outbox, context, config }: ReturnType<typeof setUp>,
  options: Partial<ConstructorParameters<typeof SendWorker>[0]>,
) {
  const worker = new SendWorker({
    access: () => null,
    outbox,
    chatDb: context.chatDb,
    send: async () => assert.fail("Not this one's job"),
    config: { ...config, sendGapSeconds: [0.001, 0.001] },
    timing: { idleMs: 5, checkMs: 5, resultMs: 150, problemMs: 20 },
    ...options,
  });
  worker.start(new PassThrough());
  t.after(() => worker.stop());
  return worker;
}

test("a lata that isn't allowed to send doesn't stop the one that is", async (t) => {
  const all = setUp(t);
  const { fixture, recipients, one, service } = all;
  recipients.allow(ANA);
  const main = startWorker(t, all, {
    isMain: true,
    send: async ({ text, service }) => {
      fixture.message({
        text,
        chat: all.ana.chat,
        columns: { is_from_me: 1, service, is_sent: 1, is_delivered: 1 },
      });
      return "asked";
    },
  });
  await aWhile();
  let asked = 0;
  startWorker(t, all, {
    send: async () => {
      asked += 1;
      return "not_permitted";
    },
  });
  const first = await service.wait(one(ANA), 2000);
  assert.deepEqual(first.counts, { delivered: 1 });
  assert.equal(asked, 0);
  // Once the main one stops, the other takes over.
  await main.stop();
  const second = await service.wait(one(ANA, "again"), 2000);
  assert.equal(second.reason, "not_permitted");
  assert.equal(asked, 1);
});

test("an interrupted text that failed isn't tried by SMS later", async (t) => {
  const all = setUp(t);
  const { fixture, service, outbox, work, requests, pass } = all;
  const interrupt = (failedBy: string, text: string) => {
    const id = all.one(ANA, text);
    service.approve(id);
    const item = outbox.claim("gone", 0, 3) as Item;
    const row = fixture.db.prepare("SELECT max(ROWID) AS id FROM message");
    outbox.begin(item, "gone", Number(row.get()?.id ?? 0), 0);
    fixture.message({
      text,
      chat: all.ana.chat,
      columns: { is_from_me: 1, service: failedBy, error: 22 },
    });
    return id;
  };
  const first = interrupt("iMessage", "one");
  const last = interrupt("SMS", "two");
  pass(61_000);
  work();
  const status = await service.wait(first, 2000);
  assert.deepEqual(status.counts, { failed: 1 });
  assert.deepEqual((await service.wait(last, 2000)).counts, { failed: 1 });
  assert.equal(requests.length, 0);
});

test("a problem that lasts is logged only now and then", async (t) => {
  const all = setUp(t);
  const lines: string[] = [];
  const outbox = new Outbox(all.fixture.dir);
  startWorker(t, all, { outbox, log: (line) => lines.push(line) });
  await aWhile();
  assert.deepEqual(lines, ["problem while sending (Error)"]);
});

test("repeating a send finds it even if the database is busy", (t) => {
  const all = setUp(t);
  const { fixture, ana, respond, context } = all;
  fixture.message({ text: "hi", ...ana });
  const id = respond(ANA, "hello", "a");
  const read = t.mock.method(context.chatDb, "read", () => {
    throw new BusyError();
  });
  assert.equal(respond(ANA, "hello", "a"), id);
  assert.throws(() => respond(ANA, "other", "a"), /different texts/);
  assert.throws(() => respond(ANA, "hello", "b"), /busy/);
  read.mock.restore();
});

test("a request_id from an earlier version is never sent again", (t) => {
  const { recipients, one, config } = setUp(t);
  recipients.allow(ANA);
  const id = one(ANA, "hello", "a");
  const db = new DatabaseSync(config.outboxPath);
  db.exec("UPDATE request SET fingerprint = 'something else'");
  db.close();
  assert.equal(one(ANA, "hello", "a"), id);
});

test("a request_id can be used again once it is forgotten", (t) => {
  const { recipients, one, service, pass } = setUp(t);
  recipients.allow(ANA);
  const first = one(ANA, "hello", "a");
  pass(31 * DAY_MS);
  const second = one(ANA, "hello", "a");
  assert.notEqual(second, first);
  assert.equal(service.status(second).state, "queued");
});

test("a reply isn't sent if the user answers while it waits", async (t) => {
  const { fixture, ana, respond, service, work, requests } = setUp(t);
  fixture.message({ text: "hi", ...ana });
  const id = respond(ANA);
  fixture.message({
    text: "mine",
    chat: ana.chat,
    columns: { is_from_me: 1, is_sent: 1 },
  });
  work();
  const { counts } = await service.wait(id, 2000);
  assert.deepEqual(counts, { already_answered: 1 });
  assert.equal(requests.length, 0);
});

test("a reply that the user approves is sent, unless they answer after that", async (t) => {
  for (const isLater of [false, true]) {
    const all = setUp(t, { LATA_SEND_PER_HOUR: "1" });
    const { fixture, ana, recipients, one, respond, service } = all;
    recipients.allow(BEN);
    one(BEN);
    fixture.message({ text: "hi", ...ana, at: ago(60_000) });
    const id = respond(ANA);
    assert.equal(service.status(id).reason, "hourly_limit");
    const mine = {
      text: "mine",
      chat: ana.chat,
      columns: { is_from_me: 1, is_sent: 1 },
    };
    if (!isLater) fixture.message({ ...mine, at: ago(30_000) });
    service.approve(id);
    if (isLater) {
      fixture.message({
        ...mine,
        at: new Date(Date.now() + 1000).toISOString(),
      });
    }
    all.work();
    const { counts } = await service.wait(id, 2000);
    assert.deepEqual(
      counts,
      isLater ? { already_answered: 1 } : { delivered: 1 },
    );
  }
});

test("no reply while another text to them is on its way", (t) => {
  const { fixture, ana, one, respond, service, outbox } = setUp(t);
  fixture.message({ text: "hi", ...ana, at: ago(60_000) });
  const id = one(ANA);
  service.approve(id);
  assert.throws(() => respond(ANA), REFUSED);
  const item = outbox.claim("test", 0, 3) as Item;
  const result = { outcome: "unconfirmed", service: null, guid: null } as const;
  outbox.settle(item, "test", result, 3);
  assert.throws(() => respond(ANA), REFUSED);
  // It may have answered only what came before it.
  fixture.message({ text: "and?", ...ana, at: ago(-1000) });
  // This one may never be approved.
  one(ANA, "waits");
  assert.equal(service.status(respond(ANA)).state, "queued");
});

test("a reply that waits for approval can be corrected", (t) => {
  const all = setUp(t, { LATA_SEND_PER_HOUR: "1" });
  const { fixture, ana, recipients, one, respond, service } = all;
  recipients.allow(BEN);
  one(BEN);
  fixture.message({ text: "hi", ...ana });
  const first = respond(ANA, "helo");
  const chat = encodeChatId(`any;-;${ANA}`);
  // The error names the one to replace.
  assert.throws(() => respond(ANA, "hello"), new RegExp(first));
  const { id } = service.reply("fixed", chat, "hello", first);
  assert.equal(service.status(id).reason, "hourly_limit");
  assert.deepEqual(service.status(first).counts, { cancelled: 1 });
});

test("whoever sends next tries again what the last one wasn't allowed to", (t) => {
  const { recipients, one, service, outbox } = setUp(t);
  recipients.allow(ANA);
  const id = one(ANA);
  const refuse = (owner: string) => {
    const item = outbox.claim(owner, 0, 3) as Item;
    outbox.release(item, owner, "not_permitted");
  };
  assert.ok(outbox.takeJob("client", false));
  refuse("client");
  assert.equal(service.status(id).reason, "not_permitted");
  // Keeping the job isn't a reason to try again.
  assert.ok(outbox.takeJob("client", false));
  assert.equal(service.status(id).state, "paused");
  assert.ok(outbox.takeJob("main", true));
  assert.equal(service.status(id).state, "queued");
  // The client hears late that it isn't allowed, and no longer has a say.
  refuse("client");
  assert.equal(service.status(id).state, "queued");
  // What the user paused stays so.
  service.pause(id);
  outbox.leaveJob("main");
  assert.ok(outbox.takeJob("client", false));
  assert.equal(service.status(id).reason, "by_user");
});

test("an answer counts even if either side's clock is wrong", async (t) => {
  // Before the reply is asked for, and while it waits.
  for (const isLater of [false, true]) {
    const { fixture, ana, respond, service, work, requests } = setUp(t);
    const mine = (ms: number) =>
      fixture.message({
        text: "mine",
        chat: ana.chat,
        at: ago(ms),
        columns: { is_from_me: 1, is_sent: 1 },
      });
    // This one really came first.
    mine(150_000);
    fixture.message({ text: "hi", ...ana, at: ago(100_000) });
    if (!isLater) {
      mine(60 * 60_000);
      assert.throws(() => respond(ANA), REFUSED);
      continue;
    }
    const id = respond(ANA);
    mine(60 * 60_000);
    work();
    const { counts } = await service.wait(id, 2000);
    assert.deepEqual(counts, { already_answered: 1 });
    assert.equal(requests.length, 0);
  }
});

test("an answer in a chat stored without the country code counts", async (t) => {
  const { fixture, ana, respond, service, work, requests } = setUp(t);
  fixture.message({ text: "hi", ...ana, at: ago(60_000) });
  const chat = fixture.chat({ identifier: "5550100001", members: [] });
  const id = respond(ANA);
  fixture.message({
    text: "mine",
    chat,
    columns: { is_from_me: 1, is_sent: 1 },
  });
  assert.throws(() => respond(ANA, "more"), REFUSED);
  work();
  assert.deepEqual((await service.wait(id, 2000)).counts, {
    already_answered: 1,
  });
  assert.equal(requests.length, 0);
});

test("a text that comes back after the user stopped it isn't sent", (t) => {
  const { recipients, one, service, outbox, pass } = setUp(t);
  recipients.allow(ANA);
  const claim = (text: string) => {
    const id = one(ANA, text);
    return { id, item: outbox.claim("client", 0, 3) as Item };
  };
  assert.ok(outbox.takeJob("client", false));
  const paused = claim("paused");
  const cancelled = claim("cancelled");
  const lost = claim("lost");
  service.pause(paused.id);
  service.cancel(cancelled.id);
  service.cancel(lost.id);
  outbox.release(paused.item, "client", "not_permitted");
  outbox.release(cancelled.item, "client", "not_permitted");
  // The process stopped before it could put this one back.
  pass(61_000);
  outbox.recover("main", new Set());
  assert.ok(outbox.takeJob("main", true));
  assert.equal(service.status(paused.id).reason, "by_user");
  assert.equal(outbox.claim("main", 0, 3), null);
  for (const { id } of [cancelled, lost]) {
    assert.deepEqual(service.status(id).counts, { cancelled: 1 });
    assert.equal(service.preview(id).texts[0]?.text, null);
    service.resume(id);
  }
  assert.equal(outbox.claim("main", 0, 3), null);
  // The user can still let the paused one go.
  service.resume(paused.id);
  assert.equal(outbox.claim("main", 0, 3)?.requestId, paused.id);
});

test("Send Later counts as an answer only once it has gone out", (t) => {
  const { fixture, ana, respond, service, change } = setUp(t);
  fixture.message({ text: "hi", ...ana, at: ago(60_000) });
  const mine = fixture.message({
    text: "later",
    chat: ana.chat,
    columns: { is_from_me: 1, schedule_type: 2 },
  });
  service.cancel(respond(ANA));
  change(mine, { is_sent: 1 });
  assert.throws(() => respond(ANA), REFUSED);
});

test("a remote agent can't answer what is too old for it to read", (t) => {
  const all = setUp(t, {
    LATA_SEND_REPLY_DAYS: "30",
    LATA_REMOTE_HISTORY_DAYS: "7",
  });
  const { fixture, ana, stranger, respond, service } = all;
  const remote = remoteSide(all);
  fixture.message({ text: "hi", ...ana, at: ago(8 * DAY_MS) });
  // Something recent in the chat, which isn't from Ana.
  fixture.message({ text: "x", sender: stranger.sender, chat: ana.chat });
  const chat = encodeChatId(`any;-;${ANA}`);
  assert.throws(() => remote.reply("a", chat, "hello"), REFUSED);
  assert.equal(service.status(respond(ANA)).state, "queued");
});

test("an answer to someone's other address counts", async (t) => {
  const { fixture, service, work, requests } = setUp(t);
  const email = "cat@example.com";
  const phone = "+15550100005";
  fixture.contacts("B", [{ first: "Cat", phones: [phone], emails: [email] }]);
  const sender = fixture.handle(email);
  const byEmail = fixture.chat({ identifier: email, members: [sender] });
  const byPhone = fixture.chat({ identifier: phone, members: [] });
  const reply = (key: string) =>
    service.reply(key, encodeChatId(`any;-;${email}`), "hello").id;
  fixture.message({ text: "hi", sender, chat: byEmail, at: ago(60_000) });
  const id = reply("a");
  const mine = { text: "mine", columns: { is_from_me: 1, is_sent: 1 } };
  fixture.message({ ...mine, chat: byPhone, at: ago(30_000) });
  assert.throws(() => reply("b"), REFUSED);
  work();
  const { counts } = await service.wait(id, 2000);
  assert.deepEqual(counts, { already_answered: 1 });
  assert.equal(requests.length, 0);
  // Also if it is still on its way there.
  fixture.message({ text: "and?", sender, chat: byEmail, at: ago(-1000) });
  service.approve(service.submit("c", [{ to: phone, text: "x" }]).id);
  assert.throws(() => reply("d"), REFUSED);
});

test("an answer counts across someone's separate contacts", (t) => {
  const [first, second, third] = ["1", "2", "3"].map(
    (digit) => `cat${digit}@example.com`,
  ) as [string, string, string];
  const phone = "+15550100005";
  for (const [name, one, two] of [
    // Linked by what they share, through a third contact.
    ["shared", [first, second], [third, phone]],
    // Linked only by name.
    ["name", [first], [phone]],
  ] as const) {
    const { fixture, service } = setUp(t);
    fixture.contacts("B", [{ first: "Cat", emails: [...one] }]);
    const isShared = name === "shared";
    fixture.contacts("C", [
      { first: isShared ? "Kitty" : "cat", emails: [two[0]], phones: [phone] },
      ...(isShared ? [{ first: "K", emails: [second, third] }] : []),
    ]);
    const sender = fixture.handle(first);
    const chat = fixture.chat({ identifier: first, members: [sender] });
    const other = fixture.chat({ identifier: phone, members: [] });
    fixture.message({ text: "hi", sender, chat, at: ago(60_000) });
    const columns = { is_from_me: 1, is_sent: 1 };
    fixture.message({ text: "mine", chat: other, columns, at: ago(30_000) });
    assert.throws(
      () => service.reply("a", encodeChatId(`any;-;${first}`), "hello"),
      REFUSED,
    );
  }
});

test("the user's own texts to themselves never allow a reply", (t) => {
  const { fixture, ana, group, respond } = setUp(t);
  const me = "+15550100050";
  fixture.contacts("B", [{ first: "Me", phones: [me] }]);
  const sender = fixture.handle(me);
  const chat = fixture.chat({ identifier: me, members: [sender] });
  // The copy that comes back, which looks like a text from someone known.
  const columns = { destination_caller_id: "(555) 010-0050" };
  fixture.message({ text: "note", sender, chat, columns });
  fixture.message({ text: "note", sender, chat: group, columns });
  assert.throws(() => respond(me), REFUSED);
  assert.throws(() => respond(GROUP), REFUSED);
  fixture.message({ text: "hi", ...ana, columns });
  assert.ok(respond(ANA));
});

test("a reply that waits for approval doesn't block or reveal itself", (t) => {
  const all = setUp(t, { LATA_SEND_PER_HOUR: "1" });
  const { fixture, ana, recipients, one, respond, service } = all;
  const remote = remoteSide(all);
  recipients.allow(BEN);
  const other = one(BEN);
  fixture.message({ text: "hi", ...ana });
  const waiting = respond(ANA);
  assert.equal(service.status(waiting).reason, "hourly_limit");
  // So that the next one is below the limit.
  service.cancel(other);
  const { id } = remote.reply("a", encodeChatId(`any;-;${ANA}`), "hello");
  assert.equal(remote.status(id).state, "queued");
});

test("a text that fails while paused is over, even once resumed", async (t) => {
  const { service, one, work, requests, replies } = setUp(t);
  replies.push({ row: {}, later: { error: 22 } });
  const id = one(ANA);
  service.approve(id);
  work();
  while (requests.length === 0) await setImmediate();
  service.pause(id);
  assert.deepEqual((await service.wait(id, 2000)).counts, { failed: 1 });
  service.resume(id);
  await aWhile();
  assert.equal(requests.length, 1);
});

test("a text that failed never goes back in the queue", async (t) => {
  // SMS can't be tried right away, for one of these reasons.
  for (const reason of ["busy", "not_permitted"] as const) {
    const all = setUp(t);
    const { fixture, service, one } = all;
    const id = one(ANA);
    service.approve(id);
    const sent: string[] = [];
    let isBusy = false;
    class SometimesBusy extends ChatDb {
      override read<T>(query: Parameters<ChatDb["read"]>[0]): T {
        if (isBusy) throw new BusyError();
        const result = super.read(query) as T;
        // Once the failure has been found, only the next attempt is busy.
        if (reason === "busy" && sent.length === 1 && result) isBusy = true;
        return result;
      }
    }
    const chatDb = new SometimesBusy(all.config.chatDbPath);
    t.after(() => chatDb.close());
    startWorker(t, all, {
      chatDb,
      send: async ({ text, service }) => {
        sent.push(service);
        if (service === "SMS") return "not_permitted";
        fixture.message({
          text,
          chat: all.ana.chat,
          columns: { is_from_me: 1, service, error: 22 },
        });
        return "asked";
      },
    });
    const { counts } = await service.wait(id, 2000);
    assert.deepEqual(counts, { failed: 1 }, reason);
    assert.deepEqual(
      sent,
      reason === "busy" ? ["iMessage"] : ["iMessage", "SMS"],
    );
  }
});
