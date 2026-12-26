import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loadConfig } from "../src/config.ts";
import { createContext } from "../src/context.ts";
import { takeAnswer } from "../src/phone/answer.ts";
import { newPairing, pairingLink } from "../src/phone/pairing.ts";
import {
  authorization,
  encryptPush,
  isPushAddress,
  type PushResult,
  sendPush,
} from "../src/phone/push.ts";
import { drawQr, qrSquares } from "../src/phone/qr.ts";
import { PhoneStore } from "../src/phone/store.ts";
import { Recipients } from "../src/recipients.ts";
import { Outbox } from "../src/send/outbox.ts";
import { SendPolicy } from "../src/send/policy.ts";
import { SendService } from "../src/send/service.ts";
import { registerSendTools } from "../src/tools/send-tools.ts";
import {
  batchProof,
  cancel,
  fakePhone,
  HOST,
  PAGE,
  pairAnswer,
  pairedPhone,
  pairProof,
} from "./fake-phone.ts";
import { Fixture } from "./fixtures/build-db.ts";

// Nothing here can reach a push service or Messages.

const ANA = "+15550100001";
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

type Message = {
  at: number;
  v: number;
  host: string;
  id: string;
  key: string;
  count: number;
};

function setUp(t: TestContext, env: Record<string, string> = {}) {
  const fixture = new Fixture();
  const config = loadConfig({ ...fixture.env, LATA_SEND: "on", ...env });
  const context = createContext(config);
  let clock = 0;
  const outbox = new Outbox(config.outboxPath, () => Date.now() + clock);
  const phones = new PhoneStore(config.phonePath);
  /** What the fake push service was given, and how it responds, in turn. */
  const pushes: Message[] = [];
  const results: PushResult[] = [];
  const service = new SendService({
    outbox,
    policy: new SendPolicy(config, context, new Recipients(config)),
    context,
    config,
    phones,
    push: async (_, message) => {
      pushes.push(message as Message);
      return results.shift() ?? "sent";
    },
  });
  t.after(() => {
    outbox.close();
    context.chatDb.close();
    fixture.cleanup();
  });
  let keys = 0;
  const ask = async (text = "hola", replaces?: string) => {
    keys += 1;
    const { id } = service.submit(String(keys), [{ to: ANA, text }], replaces);
    assert.equal(await service.askOnPhone(id), true);
    return { id, push: pushes.at(-1) as Message };
  };
  return {
    fixture,
    config,
    outbox,
    phones,
    service,
    pushes,
    results,
    ask,
    answer: (id: string, text: string) =>
      takeAnswer({ outbox, phones }, id, text),
    pass: (ms: number) => {
      clock += ms;
    },
  };
}

test("encrypts like the example in RFC 8291", () => {
  const encrypted = encryptPush(
    "When I grow up, I want to be a watermelon",
    {
      p256dh:
        "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      auth: "BTBZMqHH6r4Tts7J_aSIgg",
    },
    Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url"),
    Buffer.from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "base64url"),
  );
  assert.equal(
    Buffer.from(encrypted).toString("base64url"),
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
  );
});

test("signs for the push service, with only the page as a contact", () => {
  const { push_keys } = newPairing({ page: PAGE, host: HOST });
  const header = authorization(
    "https://web.push.apple.com/made-up",
    push_keys,
    PAGE,
    0,
  );
  const [, head = "", body = "", signature = "", k = ""] =
    /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header) ?? [];
  assert.equal(k, push_keys.public);
  assert.deepEqual(JSON.parse(Buffer.from(body, "base64url").toString()), {
    aud: "https://web.push.apple.com",
    exp: 12 * 60 * 60,
    sub: PAGE,
  });
  const point = Buffer.from(k, "base64url");
  const key = createPublicKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: point.subarray(1, 33).toString("base64url"),
      y: point.subarray(33).toString("base64url"),
    },
  });
  assert.ok(
    verify(
      "sha256",
      Buffer.from(`${head}.${body}`),
      { key, dsaEncoding: "ieee-p1363" },
      Buffer.from(signature, "base64url"),
    ),
  );
});

test("connects only to Apple's push service", () => {
  assert.ok(isPushAddress("https://web.push.apple.com/abc"));
  for (const address of [
    "http://web.push.apple.com/abc",
    "https://web.push.apple.com.example.com/abc",
    "https://push.apple.com.example.com/",
    "https://evilpush.apple.com/",
    "https://web.push.apple.com:8443/abc",
    "https://user@web.push.apple.com/abc",
    "https://127.0.0.1/",
    "nonsense",
  ]) {
    assert.equal(isPushAddress(address), false, address);
  }
});

test("pairs the phone that has the code, once, and in time", (t) => {
  const { phones, answer, config } = setUp(t);
  const pending = newPairing({ page: PAGE, host: HOST });
  phones.expect(pending);
  assert.match(
    pairingLink(pending),
    /^https:\/\/page\.example\.com\/#pair\/1\/mac\.example\.com\/[\w-]{43}\/[\w-]{87}$/,
  );
  // hilo sees the ID, which must not lead to the secret.
  assert.notEqual(pending.id, pending.secret);
  const { details, credential } = fakePhone();
  const good = pairAnswer(pending.secret, details);

  const other = newPairing({ page: PAGE, host: HOST });
  assert.deepEqual(answer(other.id, pairAnswer(other.secret, details)), {
    result: "gone",
  });
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey;
  for (const bad of [
    pairAnswer(other.secret, details),
    pairAnswer(pending.secret, { ...details, credential: undefined }),
    pairAnswer(pending.secret, {
      ...details,
      subscription: {
        ...details.subscription,
        endpoint: "https://example.com/",
      },
    }),
    pairAnswer(pending.secret, {
      ...details,
      credential: {
        id: credential,
        public_key: rsa
          .export({ format: "der", type: "spki" })
          .toString("base64url"),
      },
    }),
    JSON.stringify({ action: "pair", sealed: "" }),
    JSON.stringify({ action: "pair", sealed: "AAAA" }),
    "nonsense",
    "null",
  ]) {
    assert.deepEqual(answer(pending.id, bad), { result: "refused" });
  }
  assert.equal(phones.paired(), null);

  assert.deepEqual(answer(pending.id, good), {
    result: "paired",
    proof: pairProof(pending.secret),
  });
  assert.equal(phones.paired()?.credential.id, credential);
  assert.equal(statSync(config.phonePath).mode & 0o777, 0o600);
  // The reply was lost, so the same phone asks again, encrypted anew.
  assert.equal(
    answer(pending.id, pairAnswer(pending.secret, details)).result,
    "paired",
  );
  // Someone else who saw the code must not think that theirs is paired.
  assert.deepEqual(
    answer(pending.id, pairAnswer(pending.secret, fakePhone().details)),
    { result: "gone" },
  );
  assert.equal(phones.paired()?.credential.id, credential);

  const late = newPairing({ page: PAGE, host: HOST }, Date.now() - HOUR_MS);
  phones.expect(late);
  assert.deepEqual(answer(late.id, pairAnswer(late.secret, details)), {
    result: "gone",
  });
  // The first phone still works, because nothing took its place.
  assert.equal(phones.paired()?.credential.id, credential);
});

test("the user approves on a paired phone, once", async (t) => {
  const { phones, ask, answer, service, outbox } = setUp(t);
  const phone = pairedPhone(phones);
  const { id, push } = await ask("MARKER");
  assert.deepEqual(
    { ...push, id: "", key: "", at: 0 },
    { v: 2, host: HOST, id: "", key: "", count: 1, at: 0 },
  );
  assert.equal(service.status(id).approval_push, "sent");
  assert.ok(outbox.sealed(push.id, () => phone.credential));
  const approval = phone.approve(push.id);
  assert.deepEqual(answer(push.id, approval), {
    result: "approved",
    count: 1,
    proof: batchProof(push.key, "approved 1"),
  });
  assert.equal(service.status(id).state, "queued");
  assert.deepEqual(answer(push.id, approval), { result: "gone" });
  assert.equal(
    outbox.sealed(push.id, () => phone.credential),
    null,
  );
});

test("only the user's passkey approves, for exactly that batch", async (t) => {
  const { phones, ask, answer, service } = setUp(t);
  const phone = pairedPhone(phones);
  const { id, push } = await ask();
  const other = "A".repeat(43);
  const bad = {
    "another passkey": fakePhone().approve(push.id, {
      credential: phone.credential,
    }),
    "another credential": fakePhone().approve(push.id),
    "another batch": phone.approve(other),
    "a new passkey": phone.approve(push.id, {
      client: { type: "webauthn.create" },
    }),
    "another site": phone.approve(push.id, {
      client: { origin: `https://${HOST}` },
    }),
    "another site's passkey": phone.approve(push.id, { site: HOST }),
    "a framed page": phone.approve(push.id, { client: { crossOrigin: true } }),
    "a page framed by a named site": phone.approve(push.id, {
      client: { topOrigin: "https://example.com" },
    }),
    "nobody there": phone.approve(push.id, { flags: 0x1c }),
    "nobody checked": phone.approve(push.id, { flags: 0x19 }),
    nonsense: "{}",
  };
  for (const [name, text] of Object.entries(bad)) {
    assert.deepEqual(answer(push.id, text), { result: "refused" }, name);
  }
  assert.deepEqual(answer(other, phone.approve(other)), { result: "gone" });
  assert.equal(service.status(id).state, "waiting_for_approval");
  // None of that gets in the way of the user.
  const { result } = answer(push.id, phone.approve(push.id));
  assert.equal(result, "approved");
});

test("cancelling needs the batch's key, which hilo doesn't have", async (t) => {
  const { phones, ask, answer, service } = setUp(t);
  pairedPhone(phones);
  const { id, push } = await ask();
  assert.deepEqual(answer(push.id, cancel(push.id)), { result: "refused" });
  assert.equal(service.status(id).state, "waiting_for_approval");
  assert.deepEqual(answer(push.id, cancel(push.key)), {
    result: "cancelled",
    count: 1,
    proof: batchProof(push.key, "cancelled 1"),
  });
  assert.deepEqual(service.status(id).counts, { cancelled: 1 });
});

test("an answer about a replaced, expired or finished batch does nothing", async (t) => {
  const { phones, ask, answer, service, pass } = setUp(t);
  const phone = pairedPhone(phones);
  const first = await ask("one");
  const second = await ask("two", first.id);
  assert.deepEqual(answer(first.push.id, phone.approve(first.push.id)), {
    result: "gone",
  });
  assert.equal(service.status(second.id).state, "waiting_for_approval");
  pass(25 * HOUR_MS);
  assert.deepEqual(answer(second.push.id, phone.approve(second.push.id)), {
    result: "gone",
  });
  const third = await ask("three");
  service.approve(third.id);
  assert.deepEqual(answer(third.push.id, cancel(third.push.key)), {
    result: "gone",
  });
  assert.equal(service.status(third.id).state, "queued");
});

test("asks again only if the phone wasn't reached, or was replaced", async (t) => {
  const { phones, ask, answer, service, results, pushes } = setUp(t);
  const old = pairedPhone(phones);
  results.push("failed", "gone", "unconfirmed");
  const { id } = await ask();
  assert.equal(service.status(id).approval_push, "failed");
  await service.askOnPhone(id);
  assert.equal(service.status(id).approval_push, "phone_gone");
  await service.askOnPhone(id);
  assert.equal(service.status(id).approval_push, "unconfirmed");
  await service.askOnPhone(id);
  assert.equal(pushes.length, 3);

  const phone = pairedPhone(phones);
  assert.equal(service.status(id).approval_push, undefined);
  await service.askOnPhone(id);
  assert.equal(pushes.length, 4);
  const { id: batch = "" } = pushes.at(-1) ?? {};
  assert.deepEqual(answer(batch, old.approve(batch)), { result: "refused" });
  assert.equal(answer(batch, phone.approve(batch)).result, "approved");
});

test("a process that stopped while notifying doesn't block the next", async (t) => {
  const { phones, service, outbox, pushes, pass } = setUp(t);
  const phone = pairedPhone(phones);
  const { id } = service.submit("key", [{ to: ANA, text: "hola" }]);
  const write = () => ({
    sealed: { id: "B".repeat(43), sealed: new Uint8Array(1), key: "" },
    cancelProof: "",
    resultKey: "",
  });
  assert.ok(outbox.startPush(id, phone.credential, write));
  await service.askOnPhone(id);
  assert.equal(service.status(id).approval_push, "pending");
  assert.equal(pushes.length, 0);
  pass(2 * MINUTE_MS);
  await service.askOnPhone(id);
  assert.equal(pushes.length, 1);
  assert.equal(service.status(id).approval_push, "sent");
});

test("a removed or replaced phone can't see or cancel what waits", async (t) => {
  const { phones, ask, answer, service, outbox } = setUp(t);
  const phone = pairedPhone(phones);
  const { id, push } = await ask();
  const current = () => phones.paired()?.credential.id ?? null;
  assert.ok(outbox.sealed(push.id, current));
  for (const change of [() => phones.remove(), () => pairedPhone(phones)]) {
    change();
    assert.equal(outbox.sealed(push.id, current), null);
    for (const text of [cancel(push.key), phone.approve(push.id)]) {
      assert.deepEqual(answer(push.id, text), { result: "gone" });
    }
  }
  assert.equal(service.status(id).state, "waiting_for_approval");
});

test("a damaged phone file doesn't stop approval on the Mac", async (t) => {
  const { config, service, outbox } = setUp(t, {
    LATA_NOTIFY: "me@example.com",
    LATA_HILO_HOST: HOST,
  });
  mkdirSync(dirname(config.phonePath), { recursive: true });
  writeFileSync(config.phonePath, "{");
  const { id } = service.submit("1", [{ to: ANA, text: "hola" }]);
  assert.equal(service.canAskOnPhone(), false);
  assert.equal(await service.askOnPhone(id), true);
  assert.equal(outbox.get(id).notice, null);
  assert.equal(service.status(id).approval_push, "phone_unreadable");
  assert.equal(service.open().length, 1);
  service.approve(id);
  assert.equal(service.status(id).state, "queued");
});

test("the Mac keeps asking if the phone can't be reached", async (t) => {
  const { phones, service, ask, results } = setUp(t, {
    LATA_NOTIFY: "me@example.com",
    LATA_HILO_HOST: HOST,
  });
  assert.equal(service.canAskOnPhone(), true);
  pairedPhone(phones);
  assert.equal(service.canAskOnPhone(), true);
  results.push("gone");
  await ask();
  assert.equal(service.canAskOnPhone(), false);
  pairedPhone(phones);
  assert.equal(service.canAskOnPhone(), true);
});

test("a notification is always later than the one before", async (t) => {
  const { phones, ask, pass, pushes } = setUp(t);
  pairedPhone(phones);
  const first = await ask("one");
  pass(-HOUR_MS / 2);
  const second = await ask("two", first.id);
  await ask("three", second.id);
  const [a = 0, b = 0, c = 0] = pushes.map(({ at }) => at);
  assert.ok(a < b && b < c);
});

test("pairing again keeps the push key, unless the phone is gone", async (t) => {
  const { phones, ask, results } = setUp(t);
  pairedPhone(phones);
  const keyOfNext = () =>
    newPairing({ page: PAGE, host: HOST }, Date.now(), phones.paired())
      .push_keys.public;
  const key = phones.paired()?.push_keys.public;
  assert.equal(keyOfNext(), key);
  results.push("gone");
  await ask();
  assert.notEqual(keyOfNext(), key);
});

test("tells what never left the Mac from what may have arrived", async (t) => {
  const { phones } = setUp(t);
  pairedPhone(phones);
  const phone = phones.paired();
  assert.ok(phone);
  const failure = (cause: unknown) => () =>
    Promise.reject(new TypeError("fetch failed", { cause }));
  const from = (syscall: string) => Object.assign(new Error(), { syscall });
  const respond = (status: number) => async () =>
    new Response(null, { status });
  for (const [first, second, expected] of [
    [failure(from("getaddrinfo")), failure(from("getaddrinfo")), "failed"],
    [
      failure(new AggregateError([from("connect"), from("connect")])),
      failure(from("connect")),
      "failed",
    ],
    [failure(from("getaddrinfo")), respond(201), "sent"],
    [failure(from("read")), failure(from("connect")), "unconfirmed"],
    [failure(undefined), respond(500), "unconfirmed"],
    [respond(503), respond(503), "failed"],
    [respond(410), respond(201), "gone"],
  ] as const) {
    const answers: (() => Promise<Response>)[] = [first, second];
    const mock = t.mock.method(globalThis, "fetch", () => answers.shift()?.());
    assert.equal(await sendPush(phone, {}), expected);
    mock.mock.restore();
  }
});

test("agents can't fill the user's phone", async (t) => {
  const { phones, ask, service, pass, pushes } = setUp(t);
  pairedPhone(phones);
  let last: string | undefined;
  for (let i = 0; i < 5; i++) last = (await ask(`text ${i}`, last)).id;
  const { id } = service.submit("x", [{ to: ANA, text: "more" }], last);
  assert.equal(await service.askOnPhone(id), false);
  assert.equal(pushes.length, 5);
  pass(HOUR_MS + 1);
  assert.equal(await service.askOnPhone(id), true);
  assert.equal(pushes.length, 6);
});

test("a paired phone replaces the texts, until it is removed", async (t) => {
  const { phones, ask, service, outbox, pushes, results } = setUp(t, {
    LATA_NOTIFY: "me@example.com",
    LATA_HILO_HOST: HOST,
  });
  pairedPhone(phones);
  results.push("failed");
  const { id } = await ask();
  assert.equal(outbox.get(id).notice, null);
  assert.equal(service.status(id).approval_text, undefined);
  assert.equal(phones.remove(), true);
  await service.askOnPhone(id);
  assert.equal(pushes.length, 1);
  assert.equal(service.status(id).approval_text, "pending");
  assert.equal(service.status(id).approval_push, undefined);
});

test("tells the agent what the user can do", async (t) => {
  const { phones, service, results } = setUp(t);
  pairedPhone(phones);
  results.push("gone", "sent");
  const server = new McpServer({ name: "test", version: "0" });
  registerSendTools(server, service, {
    respond: async (_, run) => ({
      content: [{ type: "text", text: JSON.stringify(await run()) }],
    }),
    ask: async () => null,
  });
  const client = new Client({ name: "test", version: "0" });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  t.after(() => client.close());
  const send = async () => {
    const result = await client.callTool({
      name: "send_message",
      arguments: { to: ANA, text: "hola", request_id: "1" },
    });
    return JSON.parse((result.content as [{ text: string }])[0].text);
  };
  const gone = await send();
  assert.equal(gone.approval_push, "phone_gone");
  assert.match(gone.help, /phone -- pair/);
  const sent = await send();
  assert.equal(sent.approval_push, "sent");
  assert.match(sent.help, /sent a notification.*outbox -- approve/);
});

test("adds to an outbox from an earlier version", async (t) => {
  const { config, phones, ask, outbox } = setUp(t);
  outbox.open();
  outbox.close();
  const db = new DatabaseSync(config.outboxPath);
  db.exec("DROP TABLE push");
  db.close();
  pairedPhone(phones);
  assert.ok((await ask()).push);
});

test("a test database never uses the real phone", (t) => {
  const { fixture } = setUp(t);
  const real = `${process.env.HOME}/Library/Application Support/lata/phone.json`;
  assert.notEqual(loadConfig(fixture.env).phonePath, real);
  assert.throws(
    () => loadConfig({ ...fixture.env, LATA_PHONE_FILE: real }),
    /LATA_PHONE_FILE/,
  );
});

test("hilo carries answers, with a limit of their own", async (t) => {
  const { fixture, phones, ask, service } = setUp(t);
  const phone = pairedPhone(phones);
  const { id, push } = await ask("MARKER");
  const client = new Client({ name: "lata-test", version: "0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["src/remote.ts"],
    env: { ...fixture.env, LATA_ALLOW_CHATS: "all" },
    stderr: "pipe",
  });
  let log = "";
  transport.stderr?.on("data", (chunk) => {
    log += chunk;
  });
  t.after(() => client.close());
  await client.connect(transport);
  const schema = z.object({
    result: z.string(),
    count: z.number().optional(),
    proof: z.string().optional(),
  });
  const send = (batch: string, answer: string) =>
    client.request(
      { method: "approval/answer", params: { id: batch, answer } },
      schema,
    );
  // Lookups by strangers can't keep the user's answer out.
  for (let i = 0; i < 25; i++) {
    await client.request(
      { method: "approval/get", params: { id: "A".repeat(43) } },
      z.looseObject({}),
    );
  }
  assert.deepEqual(await send(push.id, phone.approve("A".repeat(43))), {
    result: "refused",
  });
  assert.deepEqual(await send(push.id, phone.approve(push.id)), {
    result: "approved",
    count: 1,
    proof: batchProof(push.key, "approved 1"),
  });
  assert.equal(service.status(id).state, "queued");
  await assert.rejects(send(push.id, "x".repeat(17 * 1024)));
  for (let i = 0; i < 7; i++) {
    assert.equal((await send(push.id, "{}")).result, "refused");
  }
  assert.equal((await send(push.id, "{}")).result, "try_again");
  assert.match(log, /approval\/answer: 1 refused/);
  assert.equal(log.match(/approval\/answer/g)?.length, 1);
  assert.ok(!log.includes("MARKER") && !log.includes(push.id));
});

test("macOS draws the code to scan", {
  skip: process.platform !== "darwin",
}, () => {
  const squares = qrSquares(
    pairingLink(newPairing({ page: PAGE, host: HOST })),
  );
  assert.ok(squares);
  // The corner that every code has, inside the empty edge.
  assert.deepEqual(
    squares.slice(1, 8).map((row) => row.slice(1, 8).map(Number).join("")),
    [
      "1111111",
      "1000001",
      "1011101",
      "1011101",
      "1011101",
      "1000001",
      "1111111",
    ],
  );
  assert.equal(
    drawQr(squares).split("\n").length,
    Math.ceil((squares.length + 6) / 2),
  );
});
