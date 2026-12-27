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
import { PhoneStore } from "../src/phone/store.ts";
import { Recipients } from "../src/recipients.ts";
import { seal } from "../src/send/approval.ts";
import type {
  SendAnswer,
  SendRequest,
  SendWithMessages,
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
  const service = new SendService({
    outbox,
    policy,
    context,
    config,
    phones: new PhoneStore(config.phonePath),
    push: async () => assert.fail("No phone is paired"),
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
    approval = config.approval,
  ) => {
    const worker = new SendWorker({
      outbox: using,
      chatDb,
      send,
      config: { ...config, approval, sendGapSeconds: gap },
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
    service,
    requests,
    replies,
    client,
    change,
    work,
    submit,
    one: (to: string, text = "hello", key?: string, replaces?: string) =>
      submit([{ to, text }], key, replaces),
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

test("a recent text from someone known allows a reply", (t) => {
  const { fixture, ana, one, service, held } = setUp(t);
  assert.equal(held(one(ANA)), "approval");
  fixture.message({ text: "hi", ...ana, at: ago(8 * DAY_MS) });
  assert.equal(held(one(ANA)), "approval");
  fixture.message({ text: "hi", ...ana, at: ago(6 * DAY_MS) });
  assert.equal(service.status(one(ANA)).state, "queued");
  const byChat = one(encodeChatId(`any;-;${ANA}`));
  assert.equal(service.status(byChat).state, "queued");
  assert.equal(service.status(byChat).texts[0]?.to, ANA);
});

test("the user's own texts and reactions don't allow a reply", (t) => {
  const { fixture, ana, one, held } = setUp(t);
  const mine = fixture.message({
    text: "hi",
    chat: ana.chat,
    columns: { is_from_me: 1 },
  });
  fixture.reaction({ to: mine, ...ana });
  assert.equal(held(one(ANA)), "approval");
});

test("a stranger's text never allows a reply, even if agents can read it", (t) => {
  const { fixture, stranger, group, one, held } = setUp(t, {
    LATA_UNKNOWN_SENDERS: "show",
  });
  fixture.message({ text: "hi", ...stranger });
  fixture.message({ text: "hi", sender: stranger.sender, chat: group });
  assert.equal(held(one(STRANGER)), "approval");
  assert.equal(held(one(GROUP)), "approval");
});

test("someone known who wrote in a group allows a reply to it", (t) => {
  const { fixture, ana, group, one, service, held } = setUp(t);
  fixture.message({ text: "hi", sender: ana.sender, chat: group });
  assert.equal(service.status(one(GROUP)).state, "queued");
  // It says nothing about texting them alone.
  assert.equal(held(one(ANA)), "approval");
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
  const { fixture, ana, ben, one, held } = setUp(t, {
    LATA_DENY_CHATS: ANA,
    LATA_ALLOW_CHATS: STRANGER,
  });
  fixture.message({ text: "hi", ...ana });
  fixture.message({ text: "hi", ...ben });
  assert.throws(() => one(ANA), /doesn't allow/);
  assert.throws(() => one(encodeChatId(`any;-;${ANA}`)), /Chat not found/);
  assert.throws(() => one(GROUP), /Chat not found/);
  // Not readable, so a text there can't be what allows a reply.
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
  assert.match(show(waiting), /1 text\nApproving this also allows 2 more /);
  service.approve(waiting);
  assert.doesNotMatch(show(waiting), /also allows/);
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
    texts.map(({ to, text }) => [formatRecipient(to), text]),
    [
      [`Ana Example (${ANA})`, "a"],
      [`${STRANGER} (not in Contacts)`, "b"],
      [
        `Group of 3, last used 2026-01-02. Members:\n  - Ana Example (${ANA})\n  - Ben Example (${BEN})\n  - ${STRANGER} (not in Contacts)\n  Name, set by any member: "Example"`,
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

/** Connects a client to the send tools, with a user who answers `answer`. */
async function setUpTools(t: TestContext, service: SendService) {
  const server = new McpServer({ name: "lata-test", version: "0.0.0" });
  const user = {
    questions: [] as Preview[],
    answer: (): boolean | null | Promise<boolean | null> => null,
  };
  registerSendTools(server, service, {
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
      formatRecipient(user.questions[0]?.texts[0]?.to),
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

test("a text to the user that can't go out is dropped, and can be sent later", async (t) => {
  const { service, work, replies, notices, reply } = setUpPhone(t);
  const { send } = await setUpTools(t, service);
  work();
  replies.push({ answer: "not_permitted", row: null });
  const failed = await send("a");
  assert.equal(failed.state, "waiting_for_approval");
  assert.equal(failed.approval_text, "failed");
  assert.equal(failed.approval_text_problem, "not_permitted");
  assert.match(failed.help, /couldn't text the user.*Automation/);
  // Nothing tries again by itself, and there is nothing to answer.
  reply("c");
  await aWhile();
  assert.equal(notices().length, 1);
  assert.equal(service.status(failed.send_id).state, "waiting_for_approval");
  const again = await send("a");
  assert.equal(again.send_id, failed.send_id);
  assert.equal(again.approval_text, "sent");
  assert.match(again.help, /has texted the user/);
  assert.equal(notices().length, 2);
  await send("a");
  assert.equal(notices().length, 2);
  // The code in the text that failed is no longer good.
  reply(notices()[0]?.code ?? "");
  await aWhile();
  assert.equal(service.status(again.send_id).state, "waiting_for_approval");
  reply(notices()[1]?.code ?? "");
  while (service.status(again.send_id).state !== "finished") {
    await setImmediate();
  }
});

test("texts to the user that failed don't use up the limit", async (t) => {
  const { service, work, replies } = setUpPhone(t);
  const { send } = await setUpTools(t, service);
  work();
  for (let i = 0; i < 6; i++) {
    replies.push({ answer: "not_permitted", row: null });
    const failed = await send("a");
    assert.equal(failed.approval_text_problem, "not_permitted");
  }
  assert.equal((await send("a")).approval_text, "sent");
});

test("approving something that was paused sends it", async (t) => {
  const { service, submit, work, ask, reply } = setUpPhone(t);
  work();
  const id = submit(batch(2));
  const { code } = await ask(id);
  service.pause(id);
  reply(code);
  while (service.status(id).state !== "finished") await setImmediate();
  assert.deepEqual(service.status(id).counts, { delivered: 2 });
});

test("a repeated call asks the user if the first one couldn't", async (t) => {
  const { service, work, notices } = setUpPhone(t);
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
  assert.equal((await send("a")).approval_text, undefined);
  assert.equal(user.questions.length, 1);
  assert.equal(notices().length, 0);
  answer(null);
  assert.equal((await asking).approval_text, "sent");
  await send("a");
  assert.equal(user.questions.length, 1);
  assert.equal(notices().length, 1);
  // After a restart, it still knows that the user was texted.
  const restarted = await setUpTools(t, service);
  await restarted.send("a");
  assert.equal(restarted.user.questions.length, 0);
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

test("agents can't text the user what looks like an answer", (t) => {
  const { fixture, ana, one, held } = setUp(t);
  fixture.message({
    text: "hi",
    ...ana,
    columns: { destination_caller_id: ME },
  });
  for (const text of ["c", " C ", "123456"]) {
    assert.throws(() => one(ME, text), /looks like an answer/);
  }
  for (const text of ["call", "12345", "1234567"]) {
    assert.equal(held(one(ME, text)), "approval");
  }
  assert.ok(one(ANA, "c"));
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
    formatPreview(service.preview(id)),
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
    formatPreview(service.preview(id)),
    [
      "1. To: Group of 3, never used. Members:",
      `  - Ana Example (${ANA})`,
      `  - Ben Example (${BEN})`,
      `  - ${STRANGER} (not in Contacts)`,
      '  Name, set by any member: "Example"',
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
    text && formatRecipient(text.to),
    `Group of 3, never used. Members:\n  - Ana Example (${ANA})\n  - Ben Example (${BEN})\n  - ${STRANGER} (not in Contacts)\n  Name, set by any member: "Mom (only) Members: Mom"`,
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

const ME = "+15550100050";
const MY_EMAIL = "me@example.com";
const PHONE = {
  LATA_NOTIFY: ME,
  LATA_HILO_HOST: "mac.example.com",
  LATA_APPROVAL_PAGE: "https://page.example.com/",
};
const NOTICE =
  /^lata: an agent wants to send (a text|\d+ texts)\.(?: This replaces the last request\.)?(?: Approving this also allows \d+ more texts? without asking\.)? Reply (\d{6}) to approve, or c to cancel\.\nhttps:\/\/page\.example\.com\/#1\/mac\.example\.com\/([\w-]{43})\/([\w-]{43})$/;

/** Like setUp, with a user who can be asked by text. */
function setUpPhone(t: TestContext, env: Record<string, string> = {}) {
  const all = setUp(t, { ...PHONE, ...env });
  const { fixture, requests, service } = all;
  const me = fixture.handle(ME);
  const chat = fixture.chat({ identifier: ME, members: [me] });
  const notices = () =>
    requests.flatMap(({ text }) => {
      const match = NOTICE.exec(text);
      return match
        ? [{ code: match[2] ?? "", id: match[3] ?? "", key: match[4] ?? "" }]
        : [];
    });
  return {
    ...all,
    me,
    chat,
    notices,
    /** Asks by text, and waits until Messages has the text. */
    ask: async (id: string) => {
      const count = notices().length;
      service.askByText(id);
      while (notices().length === count) await setImmediate();
      const notice = notices().at(-1);
      assert.ok(notice);
      return notice;
    },
    /** Something the user wrote on the phone. */
    reply: (text: string, columns: Columns = {}, at?: string) =>
      fixture.message({
        text,
        chat,
        sender: me,
        ...(at && { at }),
        columns: { is_from_me: 1, is_sent: 1, ...columns },
      }),
  };
}

/** Long enough for a worker to look for replies many times. */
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

test("an agent learns that the user was texted, but not the code", async (t) => {
  const { service, work, notices } = setUpPhone(t);
  const server = new McpServer({ name: "lata-test", version: "0.0.0" });
  registerSendTools(server, service, {
    respond: async (_, run) => ({
      content: [{ type: "text", text: JSON.stringify(await run()) }],
    }),
    ask: async () => null,
  });
  const client = new Client({ name: "lata-test", version: "0.0.0" });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(near), client.connect(far)]);
  t.after(() => client.close());
  work();
  const result = await client.callTool({
    name: "send_message",
    arguments: { to: STRANGER, text: "hello", request_id: "a" },
  });
  while (notices().length === 0) await setImmediate();
  const [notice] = notices();
  const [content] = result.content as { text: string }[];
  const status = JSON.parse(content?.text ?? "");
  assert.equal(status.approval_text, "sent");
  assert.match(status.help, /lata has texted the user/);
  for (const secret of [notice?.code, notice?.id, notice?.key]) {
    assert.ok(secret && !content?.text.includes(secret));
  }
});

test("a code approves only its own batch", async (t) => {
  const { service, submit, work, ask, reply, requests, outbox } = setUpPhone(t);
  work();
  const first = submit(batch(2));
  const one = await ask(first);
  assert.equal(service.status(first).approval_text, "sent");
  assert.ok(outbox.sealed(one.id));
  const second = submit([{ to: STRANGER, text: "hi" }], undefined, first);
  assert.deepEqual(service.status(first).counts, { cancelled: 2 });
  // Once settled, what the page showed is gone.
  assert.equal(outbox.sealed(one.id), null);
  const two = await ask(second);
  assert.notEqual(one.code, two.code);
  assert.match(requests.at(-1)?.text ?? "", /This replaces the last request/);
  reply(one.code);
  await aWhile();
  assert.equal(service.status(second).state, "waiting_for_approval");
  reply(two.code);
  while (service.status(second).state !== "finished") await setImmediate();
  assert.deepEqual(service.status(second).counts, { delivered: 1 });
  // Two that ask, the text itself, and an answer to each reply.
  assert.equal(requests.length, 5);
});

test("the page can open what is waiting, and nothing else fits its link", async (t) => {
  const { submit, work, ask, outbox } = setUpPhone(t);
  work();
  const id = submit([
    { to: ANA, text: "one\ntwo 👋" },
    { to: STRANGER, text: "hi" },
    { to: GROUP, text: "all" },
  ]);
  const notice = await ask(id);
  const sealed = outbox.sealed(notice.id);
  assert.ok(sealed);
  const hash = await crypto.subtle.digest("SHA-256", Uint8Array.from(sealed));
  assert.equal(Buffer.from(hash).toString("base64url"), notice.id);
  const { code, expires_at, texts } = await unseal(sealed, notice.key);
  assert.equal(code, notice.code);
  assert.ok(Date.parse(expires_at) > Date.now());
  // The page depends on exactly this. Changing it needs a new format version.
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
  await assert.rejects(unseal(changed, notice.key));
  const other = seal({ code: "", expires_at: "", texts: [] });
  await assert.rejects(unseal(sealed, other.key));
});

test("only the user's own new iMessage counts as a reply", async (t) => {
  const { service, submit, work, ask, reply, fixture, ana, group, me } =
    setUpPhone(t);
  work();
  const id = submit(batch(2));
  reply("c");
  const { code } = await ask(id);
  // As a faked sender would look.
  reply(code, { is_from_me: 0, service: "SMS" });
  reply("c", { is_from_me: 0, service: "SMS" });
  reply(code, { service: "SMS" });
  reply(code, { schedule_type: 2 });
  reply("c", {}, ago(DAY_MS));
  reply(`${code}0`);
  reply(`ok ${code}`);
  reply(code === "111111" ? "222222" : "111111");
  reply("cancel");
  for (const chat of [ana.chat, group]) {
    fixture.message({ text: code, chat, columns: { is_from_me: 1 } });
  }
  fixture.message({ text: code, chat: ana.chat, sender: me });
  await aWhile();
  assert.equal(service.status(id).state, "waiting_for_approval");
  reply(` ${code}\n`);
  while (service.status(id).state !== "finished") await setImmediate();
  assert.deepEqual(service.status(id).counts, { delivered: 2 });
});

test("c cancels what is waiting, and nothing approved or asked later", async (t) => {
  const { service, submit, work, ask, reply, one, requests } = setUpPhone(t);
  work();
  const approved = submit(batch(3));
  const { code } = await ask(approved);
  reply(code);
  while (service.status(approved).reason) await setImmediate();
  const asked = one(ANA);
  await ask(asked);
  reply("C");
  while (service.status(asked).state !== "finished") await setImmediate();
  assert.deepEqual(service.status(asked).counts, { cancelled: 1 });
  const later = one(STRANGER);
  const notice = await ask(later);
  await aWhile();
  assert.equal(service.status(later).state, "waiting_for_approval");
  reply(notice.code);
  while (service.status(later).state !== "finished") await setImmediate();
  while (service.status(approved).state !== "finished") await setImmediate();
  assert.deepEqual(service.status(approved).counts, { delivered: 3 });
  // Three that ask, four texts, and an answer to each reply.
  assert.equal(requests.length, 10);
});

test("a c meant for an earlier request never cancels its replacement", async (t) => {
  const { service, one, work, reply, replies, requests, outbox } =
    setUpPhone(t);
  const first = one(ANA);
  service.askByText(first);
  const second = one(STRANGER, "hi", undefined, first);
  // Messages has the text, but no result yet, so lata hasn't found it.
  replies.push({ row: null });
  work();
  service.askByText(second);
  while (!outbox.approvals()[0]?.isSending) await setImmediate();
  while (requests.length === 0) await setImmediate();
  reply("c");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(service.status(second).approval_text, "pending");
  assert.equal(service.status(second).state, "waiting_for_approval");
  // The text may have arrived after all, so now it counts.
  while (service.status(second).state !== "finished") await setImmediate();
  assert.deepEqual(service.status(second).counts, { cancelled: 1 });
});

test("a c that syncs late counts by when it was written", async (t) => {
  const { service, one, work, ask, reply } = setUpPhone(t);
  work();
  const id = one(ANA);
  const { code } = await ask(id);
  reply("c", {}, ago(5000));
  await aWhile();
  assert.equal(service.status(id).state, "waiting_for_approval");
  // The phone's clock can be behind, and a code can only mean this one.
  reply(code, {}, ago(5000));
  while (service.status(id).state !== "finished") await setImmediate();
  assert.deepEqual(service.status(id).counts, { delivered: 1 });
});

test("lata answers each reply once", async (t) => {
  const { config, service, submit, one, work, ask, reply, requests } =
    setUpPhone(t);
  const other = new Outbox(config.outboxPath);
  t.after(() => other.close());
  work();
  work(undefined, other);
  const answers = () =>
    requests.flatMap(({ text, target, service }) => {
      if (!text.startsWith("lata: ") || NOTICE.test(text)) return [];
      assert.deepEqual(target, { kind: "person", handle: ME });
      assert.equal(service, "iMessage");
      return [text];
    });
  const expected: string[] = [];
  const answered = async (text: string) => {
    expected.push(text);
    while (answers().length < expected.length) await setImmediate();
    await aWhile();
    assert.deepEqual(answers(), expected);
  };
  const unmatched =
    "lata: that doesn't match what is waiting for approval, so nothing changed.";
  const nothing = "lata: nothing is waiting for approval, so nothing changed.";

  const first = submit(batch(2));
  const { code } = await ask(first);
  reply("thanks");
  reply(code === "111111" ? "222222" : "111111");
  await answered(unmatched);
  reply(code);
  await answered("lata: approved. Sending 2 texts.");
  // It goes first, and doesn't count as one of the user's texts.
  assert.match(requests.at(-3)?.text ?? "", /^lata: approved/);
  assert.deepEqual(service.status(first).counts, { delivered: 2 });
  assert.deepEqual(service.open(), []);
  reply(code);
  await answered(nothing);

  const second = one(STRANGER);
  await ask(second);
  // Written before the latest text, so it was about something else.
  reply("c", {}, ago(5000));
  await answered(unmatched);
  reply("c");
  await answered("lata: cancelled 1 text. Nothing was sent.");
  assert.deepEqual(service.status(second).counts, { cancelled: 1 });
  reply("C");
  await answered(nothing);
});

test("an answer has no fallback, and an old message gets none", async (t) => {
  const { service, one, work, ask, reply, requests, replies } = setUpPhone(t);
  work();
  const id = one(STRANGER);
  await ask(id);
  // iCloud can add an old message at any time.
  reply("c", {}, ago(DAY_MS));
  await aWhile();
  assert.equal(requests.length, 1);
  replies.push(FAILED);
  reply("c");
  while (requests.length < 2) await setImmediate();
  await aWhile();
  assert.deepEqual(
    requests.map(({ service }) => service),
    ["iMessage", "iMessage"],
  );
  assert.deepEqual(service.status(id).counts, { cancelled: 1 });
});

test("a reply counts in a chat with any of the user's own addresses", async (t) => {
  const { fixture, ana, service, one, work, ask } = setUpPhone(t);
  fixture.message({
    text: "hi",
    ...ana,
    at: ago(9 * DAY_MS),
    columns: { destination_caller_id: MY_EMAIL },
  });
  const mine = fixture.handle(MY_EMAIL);
  const chat = fixture.chat({ identifier: MY_EMAIL, members: [mine] });
  work();
  const id = one(STRANGER);
  const { code } = await ask(id);
  fixture.message({ text: code, chat, columns: { is_from_me: 1 } });
  while (service.status(id).state !== "finished") await setImmediate();
  assert.deepEqual(service.status(id).counts, { delivered: 1 });
});

/** Adds a second address of the user's, last used this long ago. */
function secondAddress(
  { fixture, ana }: Pick<ReturnType<typeof setUpPhone>, "fixture" | "ana">,
  lastUsedMs: number,
) {
  fixture.message({
    text: "hi",
    ...ana,
    at: ago(lastUsedMs),
    columns: { destination_caller_id: MY_EMAIL },
  });
  const sender = fixture.handle(MY_EMAIL);
  const chat = fixture.chat({ identifier: MY_EMAIL, members: [sender] });
  /** What Messages stores when the user texts from there to the other one. */
  return (text: string, columns: Columns = {}, at?: string) =>
    fixture.message({
      text,
      chat,
      sender,
      ...(at && { at }),
      columns: { destination_caller_id: ME, ...columns },
    });
}

test("a reply counts even if Messages has only the received copy", async (t) => {
  const all = setUpPhone(t);
  const { service, one, work, ask, requests } = all;
  const receive = secondAddress(all, 9 * DAY_MS);
  work();
  const first = one(STRANGER);
  const { code } = await ask(first);
  receive(code);
  while (service.status(first).state !== "finished") await setImmediate();
  assert.deepEqual(service.status(first).counts, { delivered: 1 });
  const second = one(ANA);
  await ask(second);
  receive("c");
  while (service.status(second).state !== "finished") await setImmediate();
  assert.deepEqual(service.status(second).counts, { cancelled: 1 });
  await aWhile();
  // Two that ask, one text, and an answer to each reply.
  assert.equal(requests.length, 5);
});

test("a received copy counts only from the user, by iMessage", async (t) => {
  const all = setUpPhone(t);
  const { fixture, ana, me, chat, service, one, work, ask, requests } = all;
  const receive = secondAddress(all, 9 * DAY_MS);
  work();
  const id = one(STRANGER);
  const { code } = await ask(id);
  for (const text of [code, "c"]) {
    receive(text, { service: "SMS" });
    receive(text, { service: "RCS" });
    receive(text, {}, ago(DAY_MS));
    // Someone else, in their own chat, and somehow in the user's.
    const columns = { destination_caller_id: ME };
    fixture.message({ text, ...ana, columns });
    fixture.message({ text, chat, sender: ana.sender, columns });
    fixture.message({ text, chat: ana.chat, sender: me, columns });
  }
  await aWhile();
  assert.equal(service.status(id).state, "waiting_for_approval");
  assert.equal(requests.length, 1);
});

test("an address the user no longer uses can't approve", async (t) => {
  const all = setUpPhone(t);
  const { service, one, work, ask, requests } = all;
  const receive = secondAddress(all, 31 * DAY_MS);
  work();
  const id = one(STRANGER);
  const { code } = await ask(id);
  receive(code);
  await aWhile();
  assert.equal(service.status(id).state, "waiting_for_approval");
  assert.equal(requests.length, 1);
});

for (const isSentFirst of [true, false]) {
  test(`both copies of a reply count once, ${isSentFirst ? "sent" : "received"} first`, async (t) => {
    const all = setUpPhone(t);
    const { config, service, one, work, ask, reply, requests } = all;
    const other = new Outbox(config.outboxPath);
    t.after(() => other.close());
    const receive = secondAddress(all, 9 * DAY_MS);
    work();
    work(undefined, other);
    const [early, late] = isSentFirst ? [reply, receive] : [receive, reply];
    for (const isCancel of [false, true]) {
      const before = requests.length;
      const id = one(STRANGER, `text ${before}`);
      const { code } = await ask(id);
      const answer = isCancel ? "c" : code;
      early(answer);
      while (service.status(id).state !== "finished") await setImmediate();
      late(answer);
      await aWhile();
      // One that asks and one answer, and the text if it was approved.
      assert.equal(requests.length - before, isCancel ? 2 : 3);
    }
  });
}

for (const isSentFirst of [true, false]) {
  test(`a late copy of a reply doesn't count for the next request, ${isSentFirst ? "sent" : "received"} first`, async (t) => {
    const all = setUpPhone(t);
    const { service, one, work, ask, reply, requests } = all;
    const receive = secondAddress(all, 9 * DAY_MS);
    const [early, late] = isSentFirst ? [reply, receive] : [receive, reply];
    work();
    const first = one(ANA);
    await ask(first);
    const second = one(STRANGER, "hi", undefined, first);
    early("c");
    while (requests.length < 2) await setImmediate();
    await ask(second);
    late("c");
    await aWhile();
    assert.equal(service.status(second).state, "waiting_for_approval");
    // Two that ask, and one answer.
    assert.equal(requests.length, 3);
  });
}

test("what the user wrote before being asked gets no answer", async (t) => {
  const { service, one, work, ask, reply, requests } = setUpPhone(t);
  work();
  reply("c");
  const id = one(STRANGER);
  await ask(id);
  await aWhile();
  assert.equal(service.status(id).state, "waiting_for_approval");
  assert.equal(requests.length, 1);
});

/** Lets an agent text an address that lata can't know is the user's yet. */
function newAddress({
  fixture,
  recipients,
  chat,
  me,
}: ReturnType<typeof setUpPhone>) {
  recipients.allow(MY_EMAIL);
  const mine = fixture.handle(MY_EMAIL);
  const elsewhere = fixture.chat({ identifier: MY_EMAIL, members: [mine] });
  return {
    elsewhere,
    /** The copy that comes back, from the address that sent it. */
    receive: () =>
      fixture.message({
        text: "c",
        chat,
        sender: me,
        columns: { destination_caller_id: MY_EMAIL },
      }),
  };
}

test("what an agent sends to a new address of the user's isn't a reply", async (t) => {
  const all = setUpPhone(t);
  const { service, one, work, ask, requests } = all;
  const { receive } = newAddress(all);
  work();
  const waiting = one(STRANGER);
  await ask(waiting);
  await service.wait(one(MY_EMAIL, "c"), 2000);
  receive();
  await aWhile();
  assert.equal(service.status(waiting).state, "waiting_for_approval");
  assert.equal(requests.length, 2);
});

test("nor is it before lata has found what it sent", async (t) => {
  const all = setUpPhone(t);
  const { fixture, service, one, work, ask, requests, replies } = all;
  const { elsewhere, receive } = newAddress(all);
  work();
  const waiting = one(STRANGER);
  await ask(waiting);
  replies.push({ row: null });
  const sent = one(MY_EMAIL, "c");
  while (requests.length < 2) await setImmediate();
  receive();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(service.status(sent).state, "sending");
  assert.equal(service.status(waiting).state, "waiting_for_approval");
  fixture.message({
    text: "c",
    chat: elsewhere,
    columns: { is_from_me: 1, is_sent: 1, is_delivered: 1 },
  });
  await service.wait(sent, 2000);
  assert.deepEqual(service.status(sent).counts, { delivered: 1 });
  await aWhile();
  assert.equal(service.status(waiting).state, "waiting_for_approval");
  assert.equal(requests.length, 2);
});

test("declining does nothing once the user has approved", (t) => {
  const { service, one, outbox } = setUpPhone(t);
  const id = one(ANA);
  service.approve(id);
  outbox.decline(id);
  assert.deepEqual(service.status(id).counts, { queued: 1 });
});

test("a text that lata sent is never a reply", async (t) => {
  const { service, one, work, ask, reply, outbox, fixture, ana } =
    setUpPhone(t);
  fixture.message({ text: "hi", ...ana });
  one(ANA);
  const item = outbox.claim("test", 0, 3);
  assert.ok(item);
  const result = { outcome: "sent", service: "iMessage", guid: "own" } as const;
  outbox.settle(item, "test", result, 3);
  work();
  const id = one(STRANGER);
  const { code } = await ask(id);
  reply(code, { guid: "own" });
  await aWhile();
  assert.equal(service.status(id).state, "waiting_for_approval");
});

test("a code stops working once its batch is cancelled or too old", async (t) => {
  const { service, submit, work, ask, reply, pass, outbox } = setUpPhone(t);
  work();
  const cancelled = submit(batch(2));
  const first = await ask(cancelled);
  service.cancel(cancelled);
  assert.equal(outbox.sealed(first.id), null);
  reply(first.code);
  const expired = submit(batch(2));
  const second = await ask(expired);
  pass(DAY_MS + 1);
  assert.equal(outbox.sealed(second.id), null);
  reply(second.code);
  await aWhile();
  assert.deepEqual(service.status(cancelled).counts, { cancelled: 2 });
  assert.deepEqual(service.status(expired).counts, { expired: 2 });
});

test("two processes seeing the same reply send each text once", async (t) => {
  const { config, service, submit, work, ask, reply, requests } = setUpPhone(t);
  const other = new Outbox(config.outboxPath);
  t.after(() => other.close());
  work();
  work(undefined, other);
  const id = submit(batch(5));
  const { code } = await ask(id);
  reply(code);
  while (service.status(id).state !== "finished") await setImmediate();
  assert.deepEqual(service.status(id).counts, { delivered: 5 });
  // One that asks, five texts, and one answer.
  assert.equal(requests.length, 7);
});

test("a reply at the hourly limit starts one new count, as the text says", async (t) => {
  const all = setUpPhone(t, { LATA_SEND_PER_HOUR: "1" });
  const { recipients, config, service, outbox, requests } = all;
  const { one, held, work, ask, reply } = all;
  recipients.allow(ANA);
  const other = new Outbox(config.outboxPath);
  t.after(() => other.close());
  work();
  work(undefined, other);
  await service.wait(one(ANA, "first"), 2000);
  const id = one(ANA, "second");
  const { code, id: sealedId, key } = await ask(id);
  const note = "Approving this also allows 1 more text without asking. Reply";
  assert.ok(requests.at(-1)?.text.includes(note));
  const sealed = outbox.sealed(sealedId);
  assert.ok(sealed);
  assert.equal((await unseal(sealed, key)).also_allows, 1);
  reply(code);
  while (service.status(id).state !== "finished") await setImmediate();
  const free = one(ANA, "third");
  assert.notEqual(service.status(free).state, "waiting_for_approval");
  await aWhile();
  assert.equal(held(one(ANA, "fourth")), "hourly_limit");

  // Nothing is said if approving allows only what the user sees.
  const stranger = one(STRANGER);
  const plain = await ask(stranger);
  assert.doesNotMatch(requests.at(-1)?.text ?? "", /also allows/);
  const content = outbox.sealed(plain.id);
  assert.ok(content);
  assert.ok(!("also_allows" in (await unseal(content, plain.key))));
});

test("agents can't text the user, or fill the user's phone", async (t) => {
  const { fixture, ana, service, one, work, notices, recipients, pass } =
    setUpPhone(t);
  fixture.message({
    text: "hi",
    ...ana,
    columns: { destination_caller_id: MY_EMAIL },
  });
  recipients.allow(ME);
  for (const to of [
    ME,
    "555-010-0050",
    MY_EMAIL.toUpperCase(),
    encodeChatId(`any;-;${ME}`),
  ]) {
    assert.throws(() => one(to), /the user's own number or email/);
  }

  work();
  for (let count = 1; count <= 5; count++) {
    const id = one(STRANGER, `text ${count}`);
    assert.equal(service.askByText(id), true);
    // Asking twice sends one text.
    assert.equal(service.askByText(id), true);
    while (service.status(id).approval_text !== "sent") await setImmediate();
    service.cancel(id);
  }
  const id = one(STRANGER, "too many");
  assert.equal(service.askByText(id), false);
  await aWhile();
  assert.equal(notices().length, 5);
  assert.equal(service.status(id).approval_text, undefined);
  pass(60 * 60 * 1000 + 1);
  assert.equal(service.askByText(id), true);
  while (notices().length < 6) await setImmediate();
});

test("a text to the user has no fallback, and doesn't use up the limit", async (t) => {
  const { service, one, work, requests, replies, fixture, ana } = setUpPhone(t);
  replies.push(FAILED);
  work();
  const id = one(STRANGER);
  service.askByText(id);
  while (service.status(id).approval_text !== "failed") await setImmediate();
  assert.deepEqual(
    requests.map(({ service }) => service),
    ["iMessage"],
  );
  // The user can still approve on the Mac.
  assert.equal(service.status(id).state, "waiting_for_approval");
  assert.deepEqual(
    service.open().map(({ send_id }) => send_id),
    [id],
  );
  fixture.message({ text: "hi", ...ana });
  const free = Array.from({ length: 10 }, (_, index) => one(ANA, `${index}`));
  for (const each of free) assert.equal(service.status(each).reason, undefined);
});

test("cancelling before the user is asked also stops that text", async (t) => {
  const { service, one, work, requests } = setUpPhone(t);
  const id = one(STRANGER);
  service.askByText(id);
  assert.equal(service.stop(), 1);
  work();
  await aWhile();
  assert.equal(requests.length, 0);
});

test("without the settings, nobody is asked by text", async (t) => {
  const { service, one, work, requests } = setUp(t);
  const id = one(STRANGER);
  service.askByText(id);
  work();
  await aWhile();
  assert.equal(service.status(id).approval_text, undefined);
  assert.equal(requests.length, 0);
  service.cancel(id);
  // The user's own number is like any other then.
  assert.ok(one(ME));
});

test("the approval settings are checked", () => {
  assert.equal(loadConfig({}).approval, null);
  assert.deepEqual(loadConfig(PHONE).approval, {
    notify: ME,
    host: "mac.example.com",
    page: "https://page.example.com/",
  });
  for (const [change, message] of [
    [{ LATA_HILO_HOST: "" }, /together/],
    [{ LATA_NOTIFY: "" }, /together/],
    [{ LATA_NOTIFY: "me" }, /LATA_NOTIFY/],
    [{ LATA_HILO_HOST: "https://mac.example.com" }, /LATA_HILO_HOST/],
    [{ LATA_HILO_HOST: "mac.example.com/x" }, /LATA_HILO_HOST/],
    [{ LATA_APPROVAL_PAGE: "http://page.example.com/" }, /LATA_APPROVAL_PAGE/],
    [{ LATA_APPROVAL_PAGE: "https://a.example/#x" }, /LATA_APPROVAL_PAGE/],
  ] as const) {
    assert.throws(() => loadConfig({ ...PHONE, ...change }), message);
  }
});
