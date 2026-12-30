import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createDecipheriv } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "../src/config.ts";
import { createContext } from "../src/context.ts";
import { LataError } from "../src/errors.ts";
import { takeAnswer, tellProgress } from "../src/phone/answer.ts";
import { SenderRequests } from "../src/phone/ask-sender.ts";
import type { PushResult } from "../src/phone/push.ts";
import { StoppedSends } from "../src/phone/stopped.ts";
import { PhoneStore } from "../src/phone/store.ts";
import { Recipients } from "../src/recipients.ts";
import { Outbox } from "../src/send/outbox.ts";
import { SendPolicy } from "../src/send/policy.ts";
import { SendService } from "../src/send/service.ts";
import {
  type AllowStatus,
  registerAllowSender,
  type SenderToolOptions,
} from "../src/tools/sender-tools.ts";
import {
  askProgress,
  batchProof,
  cancel,
  fakePhone,
  HOST,
  pairedPhone,
} from "./fake-phone.ts";
import { Fixture } from "./fixtures/build-db.ts";

// Nothing here can reach a push service or Messages.

const ANA = "+15550100001";
const STRANGER = "+15550100009";
const OTHER = "+15550100008";
const HOUR_MS = 60 * 60 * 1000;
const daysAgo = (days: number) =>
  new Date(Date.now() - days * 24 * HOUR_MS).toISOString();

type Message = { v: number; at: number; host: string; id: string; key: string };
type Person = { sender: number; chat: number };

function setUp(
  t: TestContext,
  {
    isRemote = true,
    env = {},
  }: { isRemote?: boolean; env?: Record<string, string> } = {},
) {
  const fixture = new Fixture();
  const config = loadConfig({ ...fixture.env, ...env });
  const context = createContext(config);
  fixture.contacts("A", [{ first: "Ana", phones: [ANA] }]);
  const [ana, stranger, other] = [ANA, STRANGER, OTHER].map((id) => {
    const sender = fixture.handle(id);
    return {
      sender,
      chat: fixture.chat({ identifier: id, members: [sender] }),
    };
  }) as [Person, Person, Person];
  let clock = 0;
  const outbox = new Outbox(config.outboxPath, () => Date.now() + clock);
  const phones = new PhoneStore(config.phonePath);
  const pushes: Message[] = [];
  const results: (PushResult | Promise<PushResult>)[] = [];
  const push = async (_: unknown, message: object) => {
    pushes.push(message as Message);
    return (await results.shift()) ?? "sent";
  };
  const requestsFor = (historyDays: number | null, from = context) =>
    new SenderRequests({
      context: from,
      outbox,
      phones,
      push,
      historyDays,
    });
  const service = new SendService({
    outbox,
    policy: new SendPolicy(config, context, new Recipients(config)),
    context,
    config,
    phones,
    push,
  });
  t.after(() => {
    outbox.close();
    context.chatDb.close();
    fixture.cleanup();
  });
  /** Calls the real tool. */
  const connect = async (
    options: Partial<SenderToolOptions> = {},
    requests = requestsFor(isRemote ? 7 : null),
  ) => {
    const server = new McpServer({ name: "test", version: "0" });
    registerAllowSender(server, requests, {
      texts: context.texts,
      respond: async (_, run) => {
        try {
          const text = JSON.stringify(await run());
          return { content: [{ type: "text", text }] };
        } catch (error) {
          if (!(error instanceof LataError)) throw error;
          const content = [{ type: "text" as const, text: error.message }];
          return { isError: true, content };
        }
      },
      ...options,
    });
    const client = new Client({ name: "test", version: "0" });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(far), client.connect(near)]);
    t.after(() => client.close());
    const raw = async (sender: string) => {
      const args = { name: "allow_sender", arguments: { sender } };
      const result = await client.callTool(args);
      const [{ text }] = result.content as [{ text: string }];
      return { isError: result.isError === true, text };
    };
    return {
      raw,
      allow: async (sender = STRANGER) => {
        const { isError, text } = await raw(sender);
        assert.ok(!isError, text);
        return JSON.parse(text) as AllowStatus;
      },
      refusal: async (sender = STRANGER) => {
        const { isError, text } = await raw(sender);
        assert.ok(isError, text);
        return text;
      },
    };
  };
  const { senders } = context;
  return {
    fixture,
    config,
    outbox,
    phones,
    senders,
    service,
    pushes,
    results,
    ana,
    stranger,
    other,
    connect,
    requestsFor,
    allowed: () => senders.list().map(({ sender }) => sender),
    answer: (id: string, text: string) =>
      takeAnswer(
        { outbox, phones, senders, recipients: new Recipients(config) },
        id,
        text,
      ),
    tell: (id: string, text: string) => {
      const { chatDb } = context;
      const stopped = new StoppedSends();
      return tellProgress({ outbox, phones, chatDb, stopped }, id, text);
    },
    last: () => pushes.at(-1) as Message,
    /** What the app would show. */
    shown: () => {
      const { id, key } = pushes.at(-1) as Message;
      const current = () => phones.paired()?.credential.id ?? null;
      const sealed = outbox.sealed(id, current);
      assert.ok(sealed);
      const iv = sealed.subarray(0, 12);
      const secret = Buffer.from(key, "base64url");
      const decipher = createDecipheriv("aes-256-gcm", secret, iv);
      decipher.setAuthTag(sealed.subarray(-16));
      const opened = decipher.update(sealed.subarray(12, -16));
      return JSON.parse(Buffer.concat([opened, decipher.final()]).toString());
    },
    send: (key: string) => service.submit(key, [{ to: ANA, text: "hola" }]).id,
    pass: (ms: number) => {
      clock += ms;
    },
  };
}

test("the user allows a sender on the phone, once", async (t) => {
  const s = setUp(t);
  const phone = pairedPhone(s.phones);
  s.fixture.message({ ...s.stranger, text: "MARKER" });
  const { allow } = await s.connect();
  const waiting = await allow();
  assert.equal(waiting.state, "waiting_for_approval");
  assert.equal(waiting.approval_push, "sent");
  const { id, key, at, ...rest } = s.last();
  assert.deepEqual(rest, { v: 3, host: HOST, language: "en" });
  assert.ok(at > 0);
  // Asking what became of it doesn't notify the user again.
  assert.equal((await allow()).state, "waiting_for_approval");
  assert.equal(s.pushes.length, 1);

  const approval = phone.approve(id);
  assert.deepEqual(s.answer(id, approval), {
    result: "approved",
    count: 1,
    proof: batchProof(key, "approved 1"),
  });
  assert.deepEqual(s.allowed(), [STRANGER]);
  assert.deepEqual(await allow(), { sender: STRANGER, state: "allowed" });
  assert.deepEqual(s.answer(id, approval), { result: "gone" });
  assert.equal(
    s.outbox.sealed(id, () => phone.credential),
    null,
  );
  assert.deepEqual(s.tell(id, askProgress(key)), { result: "gone" });
});

test("shows who wrote and when, but never what", async (t) => {
  const s = setUp(t);
  const phone = pairedPhone(s.phones);
  const members = [s.ana.sender, s.stranger.sender];
  const group = s.fixture.chat({
    identifier: "chat1",
    members,
    group: true,
    name: "MARKER-name",
  });
  // Messages can have several handles for one number.
  const again = s.fixture.handle("(555) 010-0009");
  const at = daysAgo(1);
  const body = Buffer.from("MARKER-body");
  s.fixture.message({ ...s.stranger, text: "MARKER", at: daysAgo(400) });
  s.fixture.message({ ...s.stranger, sender: again, text: "MARKER", at });
  s.fixture.message({ chat: group, sender: s.stranger.sender, body, at });
  // None of these are texts from them.
  const mine = s.fixture.message({
    chat: s.stranger.chat,
    text: "MARKER-mine",
    columns: { is_from_me: 1 },
  });
  s.fixture.reaction({ ...s.stranger, to: mine });
  s.fixture.message({
    chat: group,
    sender: s.stranger.sender,
    columns: { item_type: 2, group_title: "MARKER-title" },
  });
  s.fixture.message({ chat: null, sender: s.stranger.sender, text: "MARKER" });
  s.fixture.message({ ...s.other, text: "MARKER" });

  const { raw } = await s.connect();
  const { text } = await raw("(555) 010-0009");
  const { expires_at, texts, ...content } = s.shown();
  assert.deepEqual(content, {
    kind: "sender",
    sender: STRANGER,
    language: "en",
    credential: phone.credential,
  });
  assert.equal(texts.direct, 2);
  assert.equal(texts.groups, 1);
  assert.ok(Math.abs(Date.parse(texts.last_at) - Date.parse(at)) < 1000);
  assert.ok(Date.parse(expires_at) > Date.now());
  const everything = JSON.stringify([text, s.shown(), s.pushes]);
  assert.doesNotMatch(everything, /MARKER/);
  assert.ok(!JSON.stringify(s.pushes).includes(STRANGER));
});

test("only the user's passkey allows a sender, for exactly that request", async (t) => {
  const s = setUp(t);
  const phone = pairedPhone(s.phones);
  s.fixture.message({ ...s.stranger, text: "hi" });
  const { allow } = await s.connect();
  await allow();
  const { id, key } = s.last();
  const wrong = "A".repeat(43);
  for (const [name, text] of Object.entries({
    "another passkey": fakePhone().approve(id, {
      credential: phone.credential,
    }),
    "another request": phone.approve(wrong),
    "another site": phone.approve(id, {
      client: { origin: `https://${HOST}` },
    }),
    "nobody checked": phone.approve(id, { flags: 0x19 }),
    "no signature": JSON.stringify({ action: "approve" }),
    "a sender of its own": JSON.stringify({
      ...JSON.parse(phone.approve(id)),
      sender: OTHER,
    }),
    "a forged cancel": cancel(id),
  })) {
    assert.deepEqual(s.answer(id, text), { result: "refused" }, name);
  }
  assert.deepEqual(s.answer(wrong, phone.approve(wrong)), { result: "gone" });
  assert.deepEqual(s.allowed(), []);
  assert.equal((await allow()).state, "waiting_for_approval");

  // A signature for a batch does nothing here, and the other way around.
  assert.equal(s.answer(id, cancel(key)).result, "cancelled");
  const batch = s.send("1");
  await s.service.askOnPhone(batch);
  const push = s.last();
  assert.deepEqual(s.answer(push.id, phone.approve(id)), { result: "refused" });
  assert.deepEqual(s.answer(id, phone.approve(push.id)), { result: "gone" });
  assert.deepEqual(s.allowed(), []);
  assert.equal(s.service.status(batch).state, "waiting_for_approval");
});

test("after the user declines, agents can't ask again for a day", async (t) => {
  const s = setUp(t);
  const phone = pairedPhone(s.phones);
  s.fixture.message({ ...s.stranger, text: "hi" });
  s.fixture.message({ ...s.other, text: "hi" });
  const { allow } = await s.connect();
  await allow();
  const { id, key } = s.last();
  assert.deepEqual(s.answer(id, cancel(key)), {
    result: "cancelled",
    count: 1,
    proof: batchProof(key, "cancelled 1"),
  });
  assert.deepEqual(s.answer(id, phone.approve(id)), { result: "gone" });
  const declined = await allow();
  assert.equal(declined.state, "declined");
  assert.match(declined.help ?? "", /npm run senders -- allow "\+15550100009"/);
  const local = await s.connect({ ask: async () => true }, s.requestsFor(null));
  assert.equal((await local.allow()).state, "declined");
  // Only about that sender.
  assert.equal((await allow(OTHER)).state, "waiting_for_approval");
  s.pass(23 * HOUR_MS);
  assert.equal((await allow()).state, "declined");
  assert.deepEqual(s.allowed(), []);
  s.pass(2 * HOUR_MS);
  assert.equal((await allow()).state, "waiting_for_approval");
  assert.equal(s.pushes.length, 3);
});

test("allowing on the Mac ends what the phone was asked, or answered", async (t) => {
  const s = setUp(t);
  const phone = pairedPhone(s.phones);
  s.fixture.message({ ...s.stranger, text: "hi" });
  const { allow } = await s.connect();
  const mac = s.requestsFor(null);
  await allow();
  const { id } = s.last();
  mac.allow(STRANGER);
  assert.deepEqual(s.answer(id, phone.approve(id)), { result: "gone" });
  s.senders.remove(STRANGER);
  await allow();
  s.answer(s.last().id, cancel(s.last().key));
  mac.allow(STRANGER);
  s.senders.remove(STRANGER);
  assert.equal((await allow()).state, "waiting_for_approval");
});

test("cancelling on the Mac allows nobody, and agents can ask again", async (t) => {
  const s = setUp(t);
  const phone = pairedPhone(s.phones);
  s.fixture.message({ ...s.stranger, text: "hi" });
  s.fixture.message({ ...s.other, text: "hi" });
  const { allow } = await s.connect();
  const cancelOnMac = () =>
    spawnSync(process.execPath, ["src/senders-cli.ts", "cancel"], {
      env: s.fixture.env,
      encoding: "utf8",
    });
  assert.equal(cancelOnMac().status, 1);
  await allow();
  const { id } = s.last();
  assert.equal(cancelOnMac().status, 0);
  assert.equal(cancelOnMac().status, 1);
  assert.deepEqual(s.answer(id, phone.approve(id)), { result: "gone" });
  assert.deepEqual(s.allowed(), []);
  assert.equal((await allow(OTHER)).state, "waiting_for_approval");
  assert.equal(cancelOnMac().status, 0);
  assert.equal((await allow()).state, "waiting_for_approval");
  // It doesn't undo what the user declined.
  s.answer(s.last().id, cancel(s.last().key));
  assert.equal(cancelOnMac().status, 1);
  assert.equal((await allow()).state, "declined");
});

for (const how of ["cancelled", "replaced by a send"]) {
  test(`one that was ${how} while it was sent doesn't end a newer one`, async (t) => {
    const s = setUp(t);
    const phone = pairedPhone(s.phones);
    s.fixture.message({ ...s.stranger, text: "hi" });
    s.fixture.message({ ...s.other, text: "hi" });
    const slow = Promise.withResolvers<PushResult>();
    s.results.push(slow.promise);
    const { allow } = await s.connect({ askMs: 20 });
    assert.equal((await allow()).approval_push, "pending");
    if (how === "cancelled") s.outbox.cancelSenders();
    else s.service.cancel(s.send("1"));
    assert.equal((await allow(OTHER)).approval_push, "sent");
    const { id } = s.last();
    slow.resolve("sent");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(s.answer(id, phone.approve(id)).result, "approved");
    assert.deepEqual(s.allowed(), [OTHER]);
  });
}

test("cancelling lets the next one be sent again too", async (t) => {
  const s = setUp(t);
  pairedPhone(s.phones);
  s.fixture.message({ ...s.stranger, text: "hi" });
  const { allow } = await s.connect();
  s.results.push("unconfirmed", "unconfirmed", "unconfirmed");
  await allow();
  s.outbox.cancelSenders();
  for (let i = 0; i < 4; i++) await allow();
  // One before cancelling. After it, one and its only repeat.
  assert.equal(s.pushes.length, 3);
});

test("a remote agent can ask only about someone whose texts it would see", async (t) => {
  const s = setUp(t, { env: { LATA_DENY_CHATS: OTHER } });
  pairedPhone(s.phones);
  const { refusal, allow } = await s.connect();
  s.senders.allow("55501");
  // In Contacts, allowed, and nobody: all the same, or it could tell them apart.
  const answers = [await refusal(ANA), await refusal("55501")];
  answers.push(await refusal(STRANGER));
  s.fixture.message({ ...s.stranger, text: "hi", at: daysAgo(8) });
  answers.push(await refusal(STRANGER));
  s.fixture.message({ ...s.other, text: "hi" });
  answers.push(await refusal(OTHER));
  assert.equal(new Set(answers).size, 1);
  assert.equal(s.pushes.length, 0);

  s.fixture.message({ ...s.stranger, text: "hi" });
  assert.equal((await allow()).state, "waiting_for_approval");
  s.fixture.message({ ...s.ana, text: "hi" });
  assert.equal((await allow(ANA)).state, "allowed");
});

test("the Mac can ask about someone who never wrote", async (t) => {
  const s = setUp(t, { isRemote: false });
  pairedPhone(s.phones);
  const { allow } = await s.connect({ ask: async () => null });
  assert.equal((await allow("+15550100007")).state, "waiting_for_approval");
  assert.deepEqual(s.shown().texts, { direct: 0, groups: 0, last_at: null });
});

test("asks on the Mac first, and on the phone if nobody answers", async (t) => {
  const s = setUp(t, { isRemote: false });
  const answers: (boolean | null)[] = [];
  const asked: boolean[] = [];
  const { allow, refusal } = await s.connect({
    ask: async (_, { canAskOnPhone }) => {
      asked.push(canAskOnPhone);
      return answers.shift() ?? null;
    },
  });
  assert.match(await refusal(), /did not answer/);
  pairedPhone(s.phones);
  answers.push(false);
  assert.match(await refusal(), /declined/);
  assert.equal(s.pushes.length, 0);
  assert.equal((await allow()).state, "waiting_for_approval");
  assert.deepEqual(asked, [false, true, true]);
  // The phone has it now, so the Mac doesn't ask as well.
  await allow();
  assert.equal(asked.length, 3);
  answers.push(true);
  assert.equal((await allow(OTHER)).state, "allowed");
  assert.deepEqual(s.allowed(), [OTHER]);
});

test("a send takes the place of a sender, and never the other way around", async (t) => {
  const s = setUp(t);
  const phone = pairedPhone(s.phones);
  s.fixture.message({ ...s.stranger, text: "hi" });
  const { allow, refusal } = await s.connect();
  await allow();
  const { id, key, at } = s.last();
  const send = s.send("1");
  await s.service.askOnPhone(send);
  assert.ok(s.last().at > at);
  assert.deepEqual(s.answer(id, phone.approve(id)), { result: "gone" });
  assert.deepEqual(s.answer(id, cancel(key)), { result: "gone" });
  assert.deepEqual(s.allowed(), []);

  // The send is from the Mac, so a remote agent isn't told which it is.
  const text = await refusal();
  assert.match(text, /can't ask them about this now/);
  assert.ok(!text.includes(send));
  const mac = await s.connect({}, s.requestsFor(null));
  assert.ok((await mac.refusal()).includes(send));
  assert.equal(s.service.status(send).state, "waiting_for_approval");
  s.service.cancel(send);
  assert.equal((await allow()).state, "waiting_for_approval");
});

test("a remote agent can't tell what the Mac asked, or the answer", async (t) => {
  const s = setUp(t);
  pairedPhone(s.phones);
  s.fixture.message({ ...s.stranger, text: "hi" });
  s.fixture.message({ ...s.other, text: "hi" });
  const mac = await s.connect({}, s.requestsFor(null));
  const { allow, refusal } = await s.connect();
  const send = s.send("1");
  const answers = [await refusal()];
  s.service.cancel(send);
  await mac.allow();
  // About the same sender, and about another.
  answers.push(await refusal(), await refusal(OTHER));
  s.answer(s.last().id, cancel(s.last().key));
  answers.push(await refusal());
  assert.equal(new Set(answers).size, 1);
  assert.equal(s.pushes.length, 1);
  assert.equal((await mac.allow()).state, "declined");
  // The Mac can know what a remote agent asked.
  await allow(OTHER);
  assert.equal((await mac.allow(OTHER)).state, "waiting_for_approval");
});

test("a damaged outbox doesn't keep the user from answering on the Mac", async (t) => {
  const s = setUp(t, { isRemote: false });
  mkdirSync(s.config.outboxPath, { recursive: true });
  const { allow } = await s.connect({ ask: async () => true });
  assert.equal((await allow()).state, "allowed");
  assert.deepEqual(s.allowed(), [STRANGER]);
});

test("a name with a number in it isn't that number, in any script", (t) => {
  const s = setUp(t, { isRemote: false });
  s.senders.allow("900");
  const isKnown = s.senders.check();
  assert.ok(isKnown("900"));
  for (const name of ["Bank 900", "Банк 900", "ΤΡΑΠΕΖΑ 900", "銀行900"]) {
    assert.ok(!isKnown(name), name);
    assert.throws(() => s.senders.parse(name), /Not a valid sender/);
  }
});

test("a send that needs no approval leaves a sender waiting", async (t) => {
  const s = setUp(t);
  pairedPhone(s.phones);
  new Recipients(s.config).allow(ANA);
  s.fixture.message({ ...s.stranger, text: "hi" });
  const { allow } = await s.connect();
  await allow();
  assert.equal(s.service.status(s.send("1")).state, "queued");
  await allow();
  assert.equal(s.pushes.length, 1);
});

test("asks about one sender at a time", async (t) => {
  const s = setUp(t);
  pairedPhone(s.phones);
  s.fixture.message({ ...s.stranger, text: "hi" });
  s.fixture.message({ ...s.other, text: "hi" });
  const mac = await s.connect({}, s.requestsFor(null));
  await mac.allow();
  const { allow, refusal } = await s.connect();
  assert.ok(!(await refusal(OTHER)).includes(STRANGER));
  assert.ok((await mac.refusal(OTHER)).includes(STRANGER));
  // It ends after a day, like a send.
  s.pass(25 * HOUR_MS);
  assert.equal((await allow(OTHER)).state, "waiting_for_approval");
});

test("senders and sends share the limit on notifications", async (t) => {
  const s = setUp(t);
  pairedPhone(s.phones);
  s.fixture.message({ ...s.stranger, text: "hi" });
  const { allow, refusal } = await s.connect();
  for (const key of ["1", "2"]) {
    await allow();
    const id = s.send(key);
    assert.equal(await s.service.askOnPhone(id), true);
    s.service.cancel(id);
  }
  await allow();
  const id = s.send("3");
  assert.equal(await s.service.askOnPhone(id), false);
  s.service.cancel(id);
  assert.match(await refusal(), /too often/);
  assert.equal(s.pushes.length, 5);
  s.pass(HOUR_MS + 1);
  await allow();
  assert.equal(s.pushes.length, 6);
});

test("an expired request, or a removed phone, allows nobody", async (t) => {
  const s = setUp(t);
  const phone = pairedPhone(s.phones);
  s.fixture.message({ ...s.stranger, text: "hi" });
  const { allow, refusal } = await s.connect();
  await allow();
  const first = s.last().id;
  s.pass(25 * HOUR_MS);
  assert.deepEqual(s.answer(first, phone.approve(first)), { result: "gone" });
  assert.equal(
    s.outbox.sealed(first, () => phone.credential),
    null,
  );
  await allow();
  const { id, key } = s.last();
  s.phones.remove();
  assert.match(await refusal(), /no phone is connected/);
  assert.deepEqual(s.answer(id, phone.approve(id)), { result: "gone" });
  assert.deepEqual(s.answer(id, cancel(key)), { result: "gone" });
  // A new phone is asked again, and the old one still can't answer.
  const next = pairedPhone(s.phones);
  await allow();
  const newest = s.last().id;
  assert.notEqual(newest, id);
  assert.deepEqual(s.answer(newest, phone.approve(newest)), {
    result: "refused",
  });
  assert.deepEqual(s.allowed(), []);
  assert.equal(s.answer(newest, next.approve(newest)).result, "approved");
  assert.deepEqual(s.allowed(), [STRANGER]);
});

test("says so if the phone wasn't reached, and can try again", async (t) => {
  const s = setUp(t);
  pairedPhone(s.phones);
  s.fixture.message({ ...s.stranger, text: "hi" });
  s.fixture.message({ ...s.other, text: "hi" });
  const { allow, refusal } = await s.connect();
  s.results.push("failed", "failed", "unconfirmed");
  assert.match(await refusal(), /Call again/);
  // One that the user never saw isn't in the way of another.
  assert.match(await refusal(OTHER), /Call again/);
  assert.equal((await allow()).approval_push, "unconfirmed");
  assert.equal(s.pushes.length, 3);
});

test("sends one that may not have arrived again, but only once", async (t) => {
  const s = setUp(t);
  const phone = pairedPhone(s.phones);
  s.fixture.message({ ...s.stranger, text: "hi" });
  s.fixture.message({ ...s.other, text: "hi" });
  const { allow } = await s.connect();
  s.results.push("unconfirmed", "unconfirmed");
  await allow();
  // The first may have arrived after all, and then it works.
  const { id } = s.last();
  assert.ok(s.outbox.sealed(id, () => phone.credential));
  for (let i = 0; i < 4; i++) {
    assert.equal((await allow()).approval_push, "unconfirmed");
  }
  assert.equal(s.pushes.length, 2);
  const again = s.last().id;
  assert.equal(s.answer(again, phone.approve(again)).result, "approved");
  assert.deepEqual(s.allowed(), [STRANGER]);
});

test("one that may have arrived still works if the next one fails", async (t) => {
  for (const next of [STRANGER, OTHER]) {
    for (const result of ["failed", "gone"] as const) {
      const s = setUp(t);
      const phone = pairedPhone(s.phones);
      s.fixture.message({ ...s.stranger, text: "hi" });
      s.fixture.message({ ...s.other, text: "hi" });
      const { allow, refusal } = await s.connect();
      s.results.push("unconfirmed", result);
      await allow();
      const { id } = s.last();
      await refusal(next);
      assert.equal(s.pushes.length, 2);
      assert.ok(s.outbox.sealed(id, () => phone.credential));
      assert.equal(s.answer(id, phone.approve(id)).result, "approved");
      assert.deepEqual(s.allowed(), [STRANGER]);
    }
  }
});

test("answering either of two about the same sender ends both", async (t) => {
  const s = setUp(t);
  const phone = pairedPhone(s.phones);
  s.fixture.message({ ...s.stranger, text: "hi" });
  const { allow } = await s.connect();
  s.results.push("unconfirmed", "sent");
  await allow();
  const first = s.last();
  await allow();
  const second = s.last();
  assert.equal(s.answer(first.id, cancel(first.key)).result, "cancelled");
  assert.deepEqual(s.answer(second.id, phone.approve(second.id)), {
    result: "gone",
  });
  assert.equal((await allow()).state, "declined");
  assert.deepEqual(s.allowed(), []);
});

test("asks on the Mac, but not the phone, if Contacts can't be read", async (t) => {
  const s = setUp(t, { isRemote: false });
  pairedPhone(s.phones);
  s.fixture.message({ ...s.stranger, text: "hi" });
  s.fixture.message({ ...s.other, text: "hi" });
  s.senders.allow(OTHER);
  // From before lata could read this account.
  writeFileSync(
    join(s.fixture.addressBookDir, "Sources", "A", "AddressBook-v22.abcddb"),
    "not a database",
  );
  const context = createContext(s.config);
  t.after(() => context.chatDb.close());
  const remote = await s.connect({}, s.requestsFor(7, context));
  assert.equal((await remote.allow(OTHER)).state, "allowed");
  const text = await remote.refusal();
  assert.match(text, /can't read all of Contacts/);
  assert.doesNotMatch(text, /cursor/);

  const answers = [null, true];
  const about: object[] = [];
  const mac = await s.connect(
    {
      ask: async (_, given) => {
        about.push(given);
        return answers.shift() ?? null;
      },
    },
    s.requestsFor(null, context),
  );
  assert.match(await mac.refusal(), /did not answer/);
  assert.equal((await mac.allow()).state, "allowed");
  assert.deepEqual(about[0], { canAskOnPhone: false, isUnknown: false });
  assert.equal(s.pushes.length, 0);
});

test("one that may not have arrived isn't in the way of another", async (t) => {
  const s = setUp(t);
  pairedPhone(s.phones);
  s.fixture.message({ ...s.stranger, text: "hi" });
  s.fixture.message({ ...s.other, text: "hi" });
  const { allow } = await s.connect();
  s.results.push("unconfirmed");
  await allow();
  assert.equal((await allow(OTHER)).approval_push, "sent");
});

test("a sender who is in Contacts by now isn't in the way of another", async (t) => {
  const s = setUp(t);
  const phone = pairedPhone(s.phones);
  s.fixture.message({ ...s.stranger, text: "hi" });
  s.fixture.message({ ...s.other, text: "hi" });
  const { allow, refusal } = await s.connect();
  await allow();
  const { id } = s.last();
  assert.match(await refusal(OTHER), /another sender/);
  s.fixture.contacts("B", [{ first: "New", phones: [STRANGER] }]);
  // A new context, because lata reads Contacts only every 10 minutes.
  const context = createContext(s.config);
  t.after(() => context.chatDb.close());
  const later = await s.connect({}, s.requestsFor(7, context));
  assert.equal((await later.allow(OTHER)).state, "waiting_for_approval");
  assert.deepEqual(s.answer(id, phone.approve(id)), { result: "gone" });
});

test("a slow notification doesn't hold up the answer to the agent", async (t) => {
  const s = setUp(t);
  pairedPhone(s.phones);
  s.fixture.message({ ...s.stranger, text: "hi" });
  const push = Promise.withResolvers<PushResult>();
  s.results.push(push.promise);
  const { allow } = await s.connect({ askMs: 20 });
  assert.equal((await allow()).approval_push, "pending");
  assert.equal((await allow()).approval_push, "pending");
  push.resolve("sent");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal((await allow()).approval_push, "sent");
  assert.equal(s.pushes.length, 1);
});

test("allows only plain numbers, emails and short codes", (t) => {
  const s = setUp(t, { isRemote: false });
  for (const [raw, expected] of [
    ["(555) 010-0009", STRANGER],
    ["+442079460000", "+442079460000"],
    ["Ana@Example.com", "ana@example.com"],
    ["555", "555"],
    ["55501", "55501"],
    ["123456", "123456"],
  ] as const) {
    assert.equal(s.senders.parse(raw), expected);
  }
  for (const wrong of [
    "HSBC",
    "AMAZON2",
    "12",
    "555-0100",
    "\u{3164}",
    "55501\u{3164}x",
    "\u{430}na@example.com",
    "ana@example.com (your bank)",
    "ana\u{200b}@example.com",
    'x"; echo $(id)',
  ]) {
    assert.throws(() => s.senders.parse(wrong), /Not a valid sender/, wrong);
  }
});

test("a sender name allowed before still works, and can be removed", (t) => {
  const s = setUp(t, { isRemote: false });
  s.senders.allow("55501");
  const entry = { sender: "hsbc", added_at: "2026-01-01T00:00:00Z" };
  writeFileSync(
    s.config.allowedSendersPath,
    JSON.stringify({ version: 1, senders: [entry] }),
  );
  assert.ok(s.senders.check()("HSBC"));
  s.senders.remove("HSBC");
  assert.ok(!s.senders.check()("HSBC"));
});
