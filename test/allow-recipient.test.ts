import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createDecipheriv, createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type TestContext, test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { createContext } from "../src/context.ts";
import { encodeChatId } from "../src/cursor.ts";
import { takeAnswer } from "../src/phone/answer.ts";
import { PhoneStore } from "../src/phone/store.ts";
import { Recipients } from "../src/recipients.ts";
import { Outbox } from "../src/send/outbox.ts";
import { SendPolicy } from "../src/send/policy.ts";
import { SendService } from "../src/send/service.ts";
import { batchProof, cancel, fakePhone, pairedPhone } from "./fake-phone.ts";
import { Fixture } from "./fixtures/build-db.ts";

// Nothing here can reach a push service or Messages.

const ANA = "+15550100001";
const BEN = "+15550100002";
const STRANGER = "+15550100009";
const GROUP = "iMessage;+;chat1";
const GROUPS = { LATA_ALLOW_GROUP_RECIPIENTS: "on" };
const UNKNOWN = { LATA_ALLOW_UNKNOWN_RECIPIENTS: "on" };

type Message = { id: string; key: string };

/** What the passkey signs if the user checked the box. */
const checked = (id: string) => ({
  client: {
    challenge: createHash("sha256")
      .update(`allow recipient ${id}`)
      .digest("base64url"),
  },
});

function setUp(t: TestContext, env: Record<string, string> = {}) {
  const fixture = new Fixture();
  fixture.contacts("A", [
    { first: "Ana", phones: [ANA] },
    { first: "Ben", phones: [BEN] },
  ]);
  const members = [ANA, BEN].map((id) => fixture.handle(id));
  const group = fixture.chat({
    identifier: "chat1",
    guid: GROUP,
    group: true,
    members,
  });
  const config = loadConfig({ ...fixture.env, LATA_SEND: "on", ...env });
  const context = createContext(config);
  const outbox = new Outbox(config.outboxPath);
  const phones = new PhoneStore(config.phonePath);
  const recipients = new Recipients(config);
  const pushes: Message[] = [];
  const service = new SendService({
    outbox,
    policy: new SendPolicy(config, context, recipients),
    context,
    config,
    phones,
    push: async (_, message) => {
      pushes.push(message as Message);
      return "sent";
    },
  });
  t.after(() => {
    outbox.close();
    context.chatDb.close();
    fixture.cleanup();
  });
  const phone = pairedPhone(phones);
  let keys = 0;
  const submit = (...to: string[]) => {
    keys += 1;
    const texts = to.map((each) => ({ to: each, text: "hola" }));
    return service.submit(String(keys), texts).id;
  };
  return {
    fixture,
    group,
    config,
    phone,
    recipients,
    service,
    submit,
    state: (id: string) => service.status(id).state,
    /** Asks on the phone, and returns what the app would show. */
    ask: async (...to: string[]) => {
      const id = submit(...to);
      await service.askOnPhone(id);
      const push = pushes.at(-1) as Message;
      const sealed = outbox.sealed(push.id, () => phone.credential);
      assert.ok(sealed);
      const key = Buffer.from(push.key, "base64url");
      const iv = sealed.subarray(0, 12);
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(sealed.subarray(-16));
      const opened = decipher.update(sealed.subarray(12, -16));
      const content = JSON.parse(
        Buffer.concat([opened, decipher.final()]).toString(),
      );
      return { id, push, offers: content.offers_allow, content };
    },
    answer: (id: string, text: string) =>
      takeAnswer(
        { outbox, phones, senders: context.senders, recipients },
        id,
        text,
      ),
    allowed: () => [
      ...recipients.list().map(({ recipient }) => recipient),
      ...recipients.groups().map(({ chat }) => chat),
    ],
  };
}

test("the user allows a person while approving a text, once", async (t) => {
  const s = setUp(t);
  const { id, push, offers } = await s.ask(ANA);
  assert.equal(offers, true);
  const approval = s.phone.approve(push.id, checked(push.id));
  assert.deepEqual(s.answer(push.id, approval), {
    result: "approved",
    count: 1,
    proof: batchProof(push.key, "approved 1 allowed"),
  });
  assert.equal(s.state(id), "queued");
  assert.deepEqual(s.allowed(), [ANA]);
  assert.equal(s.state(s.submit(ANA)), "queued");
  assert.equal(s.state(s.submit(BEN)), "waiting_for_approval");
  // The same answer again can't bring back someone the user removed.
  s.recipients.remove(ANA);
  assert.deepEqual(s.answer(push.id, approval), { result: "gone" });
  assert.deepEqual(s.allowed(), []);
});

test("approving without the box, or cancelling, allows nobody", async (t) => {
  const s = setUp(t);
  const first = await s.ask(ANA);
  const approval = s.phone.approve(first.push.id);
  assert.equal(s.answer(first.push.id, approval).result, "approved");
  const second = await s.ask(ANA);
  const { result } = s.answer(second.push.id, cancel(second.push.key));
  assert.equal(result, "cancelled");
  assert.deepEqual(s.allowed(), []);
});

test("offers it only for one recipient that the settings allow", async (t) => {
  const group = encodeChatId(GROUP);
  const both = { ...GROUPS, ...UNKNOWN };
  for (const [env, to, expected] of [
    [{}, [ANA], true],
    [{}, [STRANGER], undefined],
    [GROUPS, [STRANGER], undefined],
    [UNKNOWN, [STRANGER], true],
    [{}, [group], undefined],
    [UNKNOWN, [group], undefined],
    [GROUPS, [group], true],
    [both, [ANA, BEN], undefined],
  ] as const) {
    const s = setUp(t, env);
    const { id, push, offers } = await s.ask(...to);
    assert.equal(offers, expected, JSON.stringify([env, to]));
    if (offers) continue;
    // Not even the user's own passkey can allow what lata didn't offer.
    const approval = s.phone.approve(push.id, checked(push.id));
    assert.deepEqual(s.answer(push.id, approval), { result: "refused" });
    assert.equal(s.state(id), "waiting_for_approval");
    assert.deepEqual(s.allowed(), []);
  }
});

test("doesn't offer it for a text that waits for the hourly limit", async (t) => {
  const s = setUp(t, { LATA_SEND_PER_HOUR: "1" });
  s.recipients.allow(ANA);
  s.submit(ANA);
  const { content } = await s.ask(ANA);
  assert.equal(content.also_allows, 1);
  assert.ok(!("offers_allow" in content));
});

test("only the user's passkey allows a recipient, for exactly that text", async (t) => {
  const s = setUp(t);
  const { id, push } = await s.ask(ANA);
  const other = "A".repeat(43);
  const { credential } = s.phone;
  const right = checked(push.id);
  for (const [name, approval] of Object.entries({
    "another passkey": fakePhone().approve(push.id, { ...right, credential }),
    "another phone": fakePhone().approve(push.id, right),
    "another text": s.phone.approve(push.id, checked(other)),
    "another site": s.phone.approve(push.id, { ...right, site: "example.com" }),
    "without Face ID": s.phone.approve(push.id, { ...right, flags: 1 }),
    "an added field": JSON.stringify({
      ...JSON.parse(s.phone.approve(push.id)),
      allow: true,
    }),
  })) {
    assert.deepEqual(s.answer(push.id, approval), { result: "refused" }, name);
  }
  assert.equal(s.state(id), "waiting_for_approval");
  assert.deepEqual(s.allowed(), []);
});

test("nothing is approved if the recipient can't be saved", async (t) => {
  const s = setUp(t);
  const { id, push } = await s.ask(ANA);
  mkdirSync(dirname(s.config.allowedRecipientsPath), { recursive: true });
  const full = Array.from({ length: 1000 }, (_, index) => ({
    recipient: `+1555020${String(index).padStart(4, "0")}`,
    added_at: "2026-01-01T00:00:00.000Z",
  }));
  const file = { version: 1, recipients: full };
  writeFileSync(s.config.allowedRecipientsPath, JSON.stringify(file));
  const approval = s.phone.approve(push.id, checked(push.id));
  assert.deepEqual(s.answer(push.id, approval), { result: "refused" });
  assert.equal(s.state(id), "waiting_for_approval");
  // Without the box, it still works.
  const plain = s.phone.approve(push.id);
  assert.deepEqual(s.answer(push.id, plain), {
    result: "approved",
    count: 1,
    proof: batchProof(push.key, "approved 1"),
  });
});

test("allowing a group doesn't allow its members, and lasts when they change", async (t) => {
  const s = setUp(t, GROUPS);
  const chat = encodeChatId(GROUP);
  const { push } = await s.ask(chat);
  const approval = s.phone.approve(push.id, checked(push.id));
  assert.equal(s.answer(push.id, approval).result, "approved");
  assert.deepEqual(s.allowed(), [GROUP]);
  assert.equal(s.state(s.submit(chat)), "queued");
  s.fixture.db
    .prepare("INSERT INTO chat_handle_join (chat_id, handle_id) VALUES (?, ?)")
    .run(s.group, s.fixture.handle(STRANGER));
  assert.equal(s.state(s.submit(chat)), "queued");
  assert.equal(s.state(s.submit(ANA)), "waiting_for_approval");
});

test("the command on the Mac lists and removes groups", (t) => {
  const s = setUp(t);
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["src/recipients-cli.ts", ...args], {
      env: { ...process.env, ...s.fixture.env },
      encoding: "utf8",
    });
  // A list from before groups could be allowed.
  mkdirSync(dirname(s.config.allowedRecipientsPath), { recursive: true });
  const added_at = "2026-01-01T00:00:00.000Z";
  const old = { version: 1, recipients: [{ recipient: BEN, added_at }] };
  writeFileSync(s.config.allowedRecipientsPath, JSON.stringify(old));
  s.recipients.allowGroup(GROUP);
  s.recipients.allowGroup("gone");
  s.recipients.allow(ANA);
  const chat = encodeChatId(GROUP);
  const { stdout } = run("list");
  assert.match(stdout, new RegExp(`^\\${BEN}\n\\${ANA}\n`));
  assert.ok(stdout.includes(`${chat}  Group of 2`), stdout);
  assert.ok(stdout.includes(`Ana (${ANA})`), stdout);
  assert.ok(stdout.includes("A group that no longer exists"), stdout);
  assert.equal(run("remove", chat).status, 0);
  assert.equal(run("remove", encodeChatId("gone")).status, 0);
  assert.equal(run("remove", chat).status, 1);
  assert.deepEqual(s.allowed(), [BEN, ANA]);
  s.recipients.remove(BEN);
  assert.deepEqual(s.allowed(), [ANA]);
});

test("the settings must be on or off", () => {
  for (const name of [
    "LATA_ALLOW_GROUP_RECIPIENTS",
    "LATA_ALLOW_UNKNOWN_RECIPIENTS",
  ]) {
    assert.throws(() => loadConfig({ [name]: "yes" }), /must be on or off/);
  }
  const config = loadConfig({});
  assert.equal(config.allowGroupRecipients, false);
  assert.equal(config.allowUnknownRecipients, false);
});
