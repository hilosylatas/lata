import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  createDecipheriv,
  createPublicKey,
  generateKeyPairSync,
  verify,
} from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loadConfig } from "../src/config.ts";
import { createContext } from "../src/context.ts";
import type { ChatDb } from "../src/db/connection.ts";
import { createTexts } from "../src/i18n.ts";
import { testMessage } from "../src/phone/account.ts";
import { takeAnswer, tellProgress } from "../src/phone/answer.ts";
import { Connecting } from "../src/phone/connect.ts";
import {
  disconnectKey,
  newPairing,
  pairingLink,
} from "../src/phone/pairing.ts";
import {
  authorization,
  encryptPush,
  isPushAddress,
  type PushResult,
  sendPush,
} from "../src/phone/push.ts";
import { drawQr, qrSquares } from "../src/phone/qr.ts";
import { StoppedSends } from "../src/phone/stopped.ts";
import { PhoneStore } from "../src/phone/store.ts";
import { Recipients } from "../src/recipients.ts";
import { Outbox } from "../src/send/outbox.ts";
import { SendPolicy } from "../src/send/policy.ts";
import { SendService } from "../src/send/service.ts";
import { currentStates } from "../src/send/verify.ts";
import { registerSendTools } from "../src/tools/send-tools.ts";
import {
  askProgress,
  batchProof,
  cancel,
  fakePhone,
  HOST,
  PAGE,
  pairAnswer,
  pairedPhone,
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
  const stopped = new StoppedSends();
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
      takeAnswer(
        {
          outbox,
          phones,
          senders: context.senders,
          recipients: new Recipients(config),
        },
        id,
        text,
      ),
    tell: (id: string, text: string) =>
      tellProgress(
        { outbox, phones, chatDb: context.chatDb, stopped },
        id,
        text,
      ),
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

test("a phone with the QR code only waits, and in time", (t) => {
  const { phones, answer, config } = setUp(t);
  const pending = newPairing({ page: PAGE, host: HOST });
  phones.expect(pending);
  assert.match(
    pairingLink(pending),
    /^https:\/\/page\.example\.com\/#pair\/2\/mac\.example\.com\/[\w-]{43}\/[\w-]{87}$/,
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

  assert.deepEqual(answer(pending.id, good), { result: "waiting" });
  assert.equal(phones.paired(), null);
  assert.equal(phones.pending()?.candidates.length, 1);
  assert.equal(statSync(config.phonePath).mode & 0o777, 0o600);

  const late = newPairing({ page: PAGE, host: HOST }, Date.now() - HOUR_MS);
  phones.expect(late);
  assert.deepEqual(answer(late.id, pairAnswer(late.secret, details)), {
    result: "gone",
  });
});

/** What the `connect` command does, with phones that scan its QR code. */
function connecting(t: TestContext, results: PushResult[] = []) {
  const setup = setUp(t);
  const { phones, answer, config } = setup;
  const pending = newPairing({ page: PAGE, host: HOST }, Date.now(), null);
  phones.expect(pending);
  const pushes: {
    endpoint: string;
    message: { code: string; pairing: string; passkey: unknown };
  }[] = [];
  const connect = new Connecting(
    phones,
    pending,
    async ({ subscription }, message) => {
      const { endpoint } = subscription;
      pushes.push({ endpoint, message: message as never });
      return results.shift() ?? "sent";
    },
    "en",
  );
  const scan = (details = fakePhone().details) =>
    answer(pending.id, pairAnswer(pending.secret, details)).result;
  /** One that the phone would show, because it names its passkey. */
  const codeOn = ({ subscription, credential }: Details) =>
    pushes.findLast(
      ({ endpoint, message }) =>
        endpoint === subscription.endpoint &&
        isDeepStrictEqual(message.passkey, credential),
    )?.message.code;
  /** Six digits that no phone got. */
  const wrong = () => {
    const codes = pushes.map(({ message }) => message.code);
    return ["111111", "222222", "333333", "444444", "555555", "666666"].find(
      (code) => !codes.includes(code),
    ) as string;
  };
  return { ...setup, pending, connect, pushes, scan, codeOn, wrong, config };
}

type Details = ReturnType<typeof fakePhone>["details"];

/** Each has its own address, as real ones do. */
function phoneAt(name: string) {
  const phone = fakePhone();
  phone.details.subscription.endpoint = `https://web.push.apple.com/${name}`;
  return phone;
}

test("connects the phone whose code the user types, not the first", (t) => {
  const { phones, connect, pushes, scan, codeOn, pending, config } =
    connecting(t);
  const [stranger, own] = [phoneAt("stranger"), phoneAt("own")];
  assert.equal(scan(stranger.details), "waiting");
  assert.deepEqual(
    connect.sendCodes().map(({ isAnother }) => isAnother),
    [false],
  );
  assert.equal(scan(own.details), "waiting");
  assert.deepEqual(
    connect.sendCodes().map(({ isAnother }) => isAnother),
    [true],
  );
  assert.deepEqual(connect.sendCodes(), []);
  const code = codeOn(own.details) ?? "";
  assert.match(code, /^\d{6}$/);
  assert.notEqual(code, codeOn(stranger.details));
  assert.equal(pushes.length, 2);
  assert.deepEqual(pushes[1]?.message, {
    code,
    pairing: pending.id,
    passkey: own.details.credential,
    language: "en",
  });
  // Only in the memory of the command that the user started.
  assert.ok(!readFileSync(config.phonePath, "utf8").includes(`"${code}"`));
  assert.equal(phones.paired(), null);

  const entered = connect.enter(` ${code.slice(0, 3)} ${code.slice(3)}\n`);
  assert.equal(entered.result, "connected");
  assert.equal(phones.paired()?.credential.id, own.credential);
  assert.equal(phones.pending(), null);
  assert.equal(connect.isWaiting(), false);
  // The stranger's is worth nothing now, and neither is the QR code.
  assert.equal(scan(stranger.details), "gone");
  assert.equal(scan(own.details), "gone");
  assert.equal(
    connect.enter(codeOn(stranger.details) ?? "").result,
    "too_late",
  );
  assert.equal(phones.paired()?.credential.id, own.credential);
});

test("the QR code's secret can't disconnect the phone later", (t) => {
  const { phones, connect, scan, codeOn, pending, answer } = connecting(t);
  const { details } = phoneAt("own");
  scan(details);
  connect.sendCodes();
  assert.equal(connect.enter(codeOn(details) ?? "").result, "connected");
  const phone = phones.paired();
  assert.ok(phone);
  assert.equal(phone.id, pending.id);
  assert.deepEqual(answer(phone.id, cancel(disconnectKey(pending))), {
    result: "refused",
  });
  const { disconnect, connected_at } = testMessage(phone, "en", "missing", 1);
  assert.equal(connected_at, phone.paired_at);
  assert.equal(
    answer(disconnect.id, cancel(disconnect.key)).result,
    "cancelled",
  );
  assert.equal(phones.paired(), null);
});

test("a front end that saw the QR code can't get its passkey connected", (t) => {
  const { connect, scan, codeOn, phones } = connecting(t);
  const [own, thief] = [phoneAt("own"), phoneAt("thief")];
  const { subscription, credential } = own.details;
  // It passes these on in place of what the phone sent, which gets the codes.
  const swapped = [
    { subscription, credential: thief.details.credential },
    {
      subscription,
      credential: {
        id: credential.id,
        public_key: thief.details.credential.public_key,
      },
    },
  ];
  for (const details of swapped) assert.equal(scan(details), "waiting");
  connect.sendCodes();
  // They name another passkey, so the phone shows none.
  assert.equal(codeOn(own.details), undefined);
  for (const details of swapped) assert.ok(codeOn(details));
  // Once the phone's own answer gets through, its code connects only that.
  scan(own.details);
  connect.sendCodes();
  assert.equal(connect.enter(codeOn(own.details) ?? "").result, "connected");
  assert.deepEqual(phones.paired()?.credential, credential);
});

test("three wrong codes end it, and the old phone goes on working", async (t) => {
  const { phones, connect, scan, codeOn, wrong, ask, answer, pending } =
    connecting(t);
  const old = pairedPhone(phones);
  phones.expect(pending);
  const { details, approve } = phoneAt("new");
  scan(details);
  connect.sendCodes();
  // A phone that waits can't approve, and the one from before still can.
  const { push } = await ask();
  assert.equal(answer(push.id, approve(push.id)).result, "refused");
  for (const text of ["", "12345", "1234567", "abcdef"]) {
    assert.deepEqual(connect.enter(text), { result: "unreadable" });
  }
  assert.deepEqual(connect.enter(wrong()), { result: "wrong", left: 2 });
  assert.deepEqual(connect.enter(wrong()), { result: "wrong", left: 1 });
  assert.deepEqual(connect.enter(wrong()), { result: "too_many" });
  assert.equal(connect.isWaiting(), false);
  assert.equal(connect.enter(codeOn(details) ?? "").result, "too_late");
  assert.equal(scan(details), "gone");
  assert.equal(phones.paired()?.credential.id, old.credential);
  assert.equal(answer(push.id, old.approve(push.id)).result, "approved");
});

test("a code is worth nothing after 15 minutes, or once the user stops", (t) => {
  for (const end of ["time", "stop"]) {
    const { phones, connect, scan, codeOn, pending } = connecting(t);
    const { details } = phoneAt("own");
    scan(details);
    connect.sendCodes();
    if (end === "stop") connect.stop();
    else {
      const { candidates } = phones.pending() ?? { candidates: [] };
      phones.expect({ ...pending, candidates, expires_at: Date.now() - 1 });
    }
    assert.equal(connect.enter(codeOn(details) ?? "").result, "too_late");
    assert.deepEqual(connect.sendCodes(), []);
    assert.equal(phones.paired(), null);
  }
});

test("tells every phone that got a code that it stopped", async (t) => {
  const { connect, scan, pushes, pending } = connecting(t);
  const names = ["one", "two"];
  for (const name of names) scan(phoneAt(name).details);
  connect.sendCodes();
  pushes.length = 0;
  connect.stop();
  await connect.tellStopped();
  assert.deepEqual(
    pushes,
    names.map((name) => ({
      endpoint: `https://web.push.apple.com/${name}`,
      message: { stopped: true, pairing: pending.id, language: "en" },
    })),
  );
});

test("tells the phones that lost, but never the one that was connected", async (t) => {
  const { connect, scan, pushes, codeOn, phones, pending } = connecting(t);
  const [own, other] = [phoneAt("own"), phoneAt("other")];
  // The same phone, with a passkey from an earlier try.
  const { credential } = phoneAt("own").details;
  scan({ ...own.details, credential });
  scan(other.details);
  scan(own.details);
  connect.sendCodes();
  assert.equal(connect.enter(codeOn(own.details) ?? "").result, "connected");
  pushes.length = 0;
  await connect.tellStopped(phones.paired());
  assert.deepEqual(
    pushes.map(({ endpoint, message }) => [endpoint, message]),
    [
      [
        other.details.subscription.endpoint,
        { stopped: true, pairing: pending.id, another: true, language: "en" },
      ],
    ],
  );
});

test("tells the phone that was connected before, unless it is the same", async (t) => {
  for (const kind of ["other", "same", "loses"]) {
    const { connect, scan, pushes, codeOn, phones, pending } = connecting(t);
    const old = pairedPhone(phones);
    const before = phones.paired();
    assert.ok(before);
    phones.expect(pending);
    const { details } = kind === "same" ? old : phoneAt("new");
    scan(details);
    if (kind === "loses") scan(old.details);
    connect.sendCodes();
    assert.equal(connect.enter(codeOn(details) ?? "").result, "connected");
    pushes.length = 0;
    await connect.tellStopped(phones.paired());
    // Once, and about the latest that it took part in.
    const pairing = kind === "loses" ? pending.id : before.id;
    const told = {
      endpoint: old.details.subscription.endpoint,
      message: {
        stopped: true,
        pairing,
        another: true,
        ...(kind === "loses" && { connection: before.id }),
        language: "en",
      },
    };
    assert.deepEqual(pushes, kind === "same" ? [] : [told]);
  }
});

test("a stranger with the old phone's address can't keep the warning from it", async (t) => {
  const { connect, scan, pushes, codeOn, phones, pending } = connecting(t);
  const old = pairedPhone(phones);
  const before = phones.paired();
  phones.expect(pending);
  const [own, fake] = [phoneAt("new"), phoneAt("fake")];
  const { endpoint } = old.details.subscription;
  fake.details.subscription.endpoint = endpoint;
  scan(fake.details);
  scan(own.details);
  connect.sendCodes();
  connect.enter(codeOn(own.details) ?? "");
  pushes.length = 0;
  await connect.tellStopped(phones.paired());
  const pairings = pushes.map(({ message }) => message.pairing);
  assert.deepEqual(pairings, [before?.id, pending.id]);
});

test("a phone whose connection stays isn't told that the user stopped", async (t) => {
  const { connect, scan, pushes, phones, pending } = connecting(t);
  pairedPhone(phones);
  phones.expect(pending);
  scan(phoneAt("new").details);
  connect.sendCodes();
  pushes.length = 0;
  connect.stop();
  await connect.tellStopped();
  assert.deepEqual(
    pushes.map(({ endpoint }) => endpoint),
    ["https://web.push.apple.com/new"],
  );
});

test("a phone that asks again gets the same code, a few times", async (t) => {
  const { connect, scan, pushes, phones } = connecting(t, ["failed"]);
  const { details } = phoneAt("own");
  scan(details);
  assert.equal(await connect.sendCodes()[0]?.result, "failed");
  scan(details);
  const [again] = connect.sendCodes();
  assert.equal(again?.isAnother, false);
  assert.equal(await again?.result, "sent");
  for (let i = 0; i < 10; i += 1) {
    assert.equal(scan(details), "waiting");
    connect.sendCodes();
  }
  // The one that failed doesn't count.
  assert.equal(pushes.length, 6);
  scan(details);
  assert.equal(await connect.sendCodes()[0]?.result, "too_often");
  assert.deepEqual(connect.sendCodes(), []);
  assert.equal(new Set(pushes.map(({ message }) => message.code)).size, 1);
  assert.equal(phones.pending()?.candidates.length, 1);
});

test("a phone whose address is gone gets another with the next QR code", async (t) => {
  for (const isSame of [true, false]) {
    const { phones, connect, scan, pending } = connecting(t, ["gone"]);
    const old = pairedPhone(phones);
    const kept = phones.keysToKeep();
    assert.ok(kept);
    phones.expect({ ...pending, push_keys: kept });
    const { details } = isSame ? old : phoneAt("another");
    scan(details);
    assert.equal(await connect.sendCodes()[0]?.result, "gone");
    // Another phone's says nothing about the one that is connected.
    assert.equal(phones.paired()?.is_gone ?? false, isSame);
    // It may go on sending the same address for as long as the key is the same.
    assert.equal(phones.keysToKeep(), null);
  }
});

test("a dead key stays dead, also if the next one dies too", (t) => {
  const { phones } = setUp(t);
  pairedPhone(phones);
  const phone = phones.paired();
  assert.ok(phone);
  const goneFor = (push_keys: typeof phone.push_keys) =>
    phones.candidateGone({
      ...phone,
      push_keys,
      subscription: phoneAt("other").details.subscription,
    });
  goneFor(phone.push_keys);
  assert.equal(phones.keysToKeep(), null);
  goneFor(newPairing({ page: PAGE, host: HOST }).push_keys);
  assert.equal(phones.keysToKeep(), null);
  assert.equal(phones.paired()?.is_gone, undefined);
  // The next phone has a key of its own.
  pairedPhone(phones);
  assert.deepEqual(phones.keysToKeep(), phones.paired()?.push_keys);
});

test("a key stays dead if another phone connects with it", async (t) => {
  for (const isReplacing of [false, true]) {
    const { phones, connect, scan, codeOn, pending } = connecting(t, ["gone"]);
    if (isReplacing) {
      pairedPhone(phones);
      const kept = phones.keysToKeep();
      assert.ok(kept);
      phones.expect({ ...pending, push_keys: kept });
    }
    const [dead, own] = [phoneAt("dead").details, phoneAt("own").details];
    scan(dead);
    assert.equal(await connect.sendCodes()[0]?.result, "gone");
    scan(own);
    assert.equal(await connect.sendCodes()[0]?.result, "sent");
    assert.equal(connect.enter(codeOn(own) ?? "").result, "connected");
    assert.equal(phones.keysToKeep(), null);
    // Its own address works.
    assert.equal(phones.paired()?.is_gone, undefined);
  }
});

test("a busy file doesn't hide that an address is gone", async (t) => {
  const { phones, connect, scan, pending, config } = connecting(t, ["gone"]);
  const { details } = pairedPhone(phones);
  const kept = phones.keysToKeep();
  assert.ok(kept);
  phones.expect({ ...pending, push_keys: kept });
  scan(details);
  const lock = `${config.phonePath}.lock`;
  const [sent] = connect.sendCodes();
  writeFileSync(lock, "");
  assert.equal(await sent?.result, "gone");
  rmSync(lock);
  assert.deepEqual(phones.keysToKeep(), kept);
  // It is saved the next time, or when the user stops.
  connect.stop();
  assert.equal(phones.keysToKeep(), null);
  assert.equal(phones.paired()?.is_gone, true);
});

test("a busy file costs no code, and allows no extra try", (t) => {
  const { phones, connect, scan, codeOn, wrong, config } = connecting(t);
  const { details } = phoneAt("own");
  scan(details);
  connect.sendCodes();
  const code = codeOn(details) ?? "";
  const lock = `${config.phonePath}.lock`;
  writeFileSync(lock, "");
  assert.throws(() => connect.enter(code), /another process. Try again/);
  rmSync(lock);
  assert.equal(phones.paired(), null);
  connect.enter(wrong());
  connect.enter(wrong());
  writeFileSync(lock, "");
  assert.equal(connect.enter(wrong()).result, "too_many");
  rmSync(lock);
  assert.equal(connect.isWaiting(), false);
  assert.equal(connect.enter(code).result, "too_late");
  assert.equal(phones.paired(), null);
});

test("the same code works once the file isn't busy", (t) => {
  const { connect, scan, codeOn, config } = connecting(t);
  const { details } = phoneAt("own");
  scan(details);
  connect.sendCodes();
  const lock = `${config.phonePath}.lock`;
  writeFileSync(lock, "");
  assert.throws(() => connect.enter(codeOn(details) ?? ""));
  rmSync(lock);
  assert.equal(connect.enter(codeOn(details) ?? "").result, "connected");
});

test("only a few phones can wait, each with its own code", (t) => {
  const { connect, scan, pushes, phones } = connecting(t);
  const all = ["a", "b", "c", "d", "e"].map((name) => phoneAt(name).details);
  for (const details of all) assert.equal(scan(details), "waiting");
  assert.equal(scan(phoneAt("f").details), "refused");
  assert.equal(scan(all[0]), "waiting");
  connect.sendCodes();
  assert.equal(new Set(pushes.map(({ message }) => message.code)).size, 5);
  assert.equal(phones.pending()?.candidates.length, 5);
});

test("refuses an app that wouldn't ask for the code", (t) => {
  const { answer, pending, phones } = connecting(t);
  const { details } = fakePhone();
  assert.deepEqual(
    answer(pending.id, pairAnswer(pending.secret, details, "key")),
    { result: "refused" },
  );
  assert.deepEqual(phones.pending()?.candidates, []);
});

test("a phone can disconnect itself, and only itself", async (t) => {
  const { phones, answer, service, ask } = setUp(t);
  const phone = pairedPhone(phones);
  const first = phones.paired();
  assert.ok(first);
  const { id } = first;
  const key = disconnectKey(first);
  const { id: waiting, push } = await ask();
  // hilo knows the ID, and the keys of a batch do nothing here.
  assert.notEqual(key, first.secret);
  for (const bad of [cancel(push.key), cancel(first.secret)]) {
    assert.deepEqual(answer(id, bad), { result: "refused" });
  }
  assert.deepEqual(answer(id, phone.approve(id)), { result: "gone" });
  assert.deepEqual(answer(push.id, cancel(key)), { result: "refused" });
  assert.equal(phones.paired()?.id, id);

  // The user is already connecting another one.
  const pending = newPairing({ page: PAGE, host: HOST });
  phones.expect(pending);
  assert.deepEqual(answer(id, cancel(key)), {
    result: "cancelled",
    count: 1,
    proof: batchProof(key, "cancelled 1"),
  });
  assert.equal(phones.paired(), null);
  assert.equal(phones.pending()?.id, pending.id);
  assert.equal(service.canAskOnPhone(), false);
  assert.equal(service.status(waiting).state, "waiting_for_approval");
  assert.deepEqual(answer(push.id, phone.approve(push.id)), { result: "gone" });

  // The reply was lost, and the phone tries again after another connected.
  pairedPhone(phones);
  assert.deepEqual(answer(id, cancel(key)), { result: "gone" });
  assert.ok(phones.paired());
});

test("the user approves on a paired phone, once", async (t) => {
  const { phones, ask, answer, service, outbox } = setUp(t);
  const phone = pairedPhone(phones);
  const { id, push } = await ask("MARKER");
  assert.deepEqual(
    { ...push, id: "", key: "", at: 0 },
    { v: 2, host: HOST, id: "", key: "", count: 1, at: 0, language: "en" },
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

test("approving in the app at the hourly limit starts a new count", async (t) => {
  const { config, phones, ask, answer, service, outbox } = setUp(t, {
    LATA_SEND_PER_HOUR: "1",
  });
  new Recipients(config).allow(ANA);
  const phone = pairedPhone(phones);
  const free = (key: string) => {
    const { id } = service.submit(key, [{ to: ANA, text: key }]);
    return service.status(id).state === "queued";
  };
  assert.ok(free("first"));
  const { push } = await ask("second");
  const sealed = outbox.sealed(push.id, () => phone.credential);
  assert.ok(sealed);
  const key = Buffer.from(push.key, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
  decipher.setAuthTag(sealed.subarray(-16));
  const opened = decipher.update(sealed.subarray(12, -16));
  assert.equal(JSON.parse(opened.toString()).also_allows, 1);
  const told = batchProof(push.key, "also allows 1");
  const approval = phone.approve(push.id, { told });
  assert.equal(answer(push.id, approval).result, "approved");
  assert.ok(free("third"));
  assert.ok(!free("fourth"));
});

test("an app that didn't say what else it allows approves only the batch", async (t) => {
  for (const wrong of ["", "also allows 2", "approved 1"]) {
    const { config, phones, ask, answer, service } = setUp(t, {
      LATA_SEND_PER_HOUR: "1",
    });
    new Recipients(config).allow(ANA);
    const phone = pairedPhone(phones);
    const submit = (key: string) =>
      service.status(service.submit(key, [{ to: ANA, text: key }]).id).state;
    assert.equal(submit("first"), "queued");
    const { id, push } = await ask("second");
    const told = wrong && batchProof(push.key, wrong);
    const approval = phone.approve(push.id, { told });
    assert.equal(answer(push.id, approval).result, "approved");
    assert.equal(service.status(id).state, "queued");
    assert.equal(submit("third"), "waiting_for_approval");
  }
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
    offersAllow: false,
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
  const { config, service } = setUp(t);
  mkdirSync(dirname(config.phonePath), { recursive: true });
  writeFileSync(config.phonePath, "{");
  const { id } = service.submit("1", [{ to: ANA, text: "hola" }]);
  assert.equal(service.canAskOnPhone(), false);
  assert.equal(await service.askOnPhone(id), true);
  assert.equal(service.status(id).approval_push, "phone_unreadable");
  assert.equal(service.open().length, 1);
  service.approve(id);
  assert.equal(service.status(id).state, "queued");
});

test("the Mac keeps asking if the phone can't be reached", async (t) => {
  const { phones, service, ask, results } = setUp(t);
  assert.equal(service.canAskOnPhone(), false);
  pairedPhone(phones);
  assert.equal(service.canAskOnPhone(), true);
  results.push("gone");
  await ask();
  assert.equal(service.canAskOnPhone(), false);
  pairedPhone(phones);
  assert.equal(service.canAskOnPhone(), true);
});

test("tells the app how sending goes, once it is approved", async (t) => {
  const { phones, service, outbox, answer, tell, pushes, pass } = setUp(t);
  const phone = pairedPhone(phones);
  const texts = ["1", "2", "3", "4", "5"].map((digit) => ({
    to: `+1555010000${digit}`,
    text: "MARKER",
  }));
  const { id } = service.submit("batch", texts);
  await service.askOnPhone(id);
  const push = pushes.at(-1) as Message;
  const ask = () => tell(push.id, askProgress(push.key));
  // Nothing to tell while it waits.
  assert.deepEqual(ask(), { result: "gone" });
  answer(push.id, phone.approve(push.id));

  const counts = { sent: 0, failed: 0, unclear: 0, waiting: 5 };
  const nonce = "n".repeat(22);
  const reply = (progress: object) => ({
    result: "progress",
    progress,
    proof: batchProof(
      push.key,
      ["progress", nonce, ...Object.values(progress)].join(" "),
    ),
  });
  assert.deepEqual(ask(), reply({ ...counts, is_paused: false }));
  for (const [outcome, name] of [
    ["delivered", "sent"],
    ["sent", "sent"],
    ["failed", "failed"],
    ["unconfirmed", "unclear"],
  ] as const) {
    const item = outbox.claim("me", 0, 10);
    assert.ok(item);
    outbox.begin(item, "me", 0, 0);
    const result = { outcome, service: null, guid: null };
    outbox.settle(item, "me", result, 10);
    counts[name] += 1;
    counts.waiting -= 1;
    assert.deepEqual(ask(), reply({ ...counts, is_paused: false }));
  }
  service.pause(id);
  assert.deepEqual(ask(), reply({ ...counts, is_paused: true }));
  service.cancel(id);
  const last = { ...counts, failed: 2, waiting: 0, is_paused: false };
  assert.deepEqual(ask(), reply(last));
  assert.ok(!JSON.stringify(ask()).includes("MARKER"));

  // hilo knows the ID, but not the key.
  assert.deepEqual(tell(push.id, askProgress(push.id)), {
    result: "refused",
  });
  // The user may look days later. After that, or once the phone is removed,
  // there is nothing to follow.
  pass(5 * 24 * HOUR_MS);
  assert.deepEqual(ask(), reply(last));
  pass(4 * 24 * HOUR_MS);
  assert.deepEqual(ask(), { result: "gone" });
  pass(-9 * 24 * HOUR_MS);
  assert.equal(ask().result, "progress");
  phones.remove();
  assert.deepEqual(ask(), { result: "gone" });
});

/** The counts that the app is told, for a batch of this many. */
async function followedBatch(t: TestContext, count: number) {
  const app = setUp(t);
  const phone = pairedPhone(app.phones);
  const texts = Array.from({ length: count }, (_, index) => ({
    to: `+1555010000${index}`,
    text: "hola",
  }));
  const { id } = app.service.submit("batch", texts);
  await app.service.askOnPhone(id);
  const push = app.pushes.at(-1) as Message;
  app.answer(push.id, phone.approve(push.id));
  const progress = () => {
    const reply = app.tell(push.id, askProgress(push.key));
    assert.ok(reply.result === "progress");
    return reply.progress;
  };
  /** Hands the next text to Messages, without a result yet. */
  const send = () => {
    const item = app.outbox.claim("me", 0, 10);
    assert.ok(item);
    app.outbox.begin(item, "me", 0, 0);
    return item;
  };
  return { ...app, id, progress, send };
}

for (const stop of ["cancel", "pause"] as const) {
  test(`a ${stop} while the last text is being sent isn't a pause`, async (t) => {
    const { id, service, progress, send } = await followedBatch(t, 2);
    send();
    if (stop === "pause") send();
    service[stop](id);
    const { waiting, failed, is_paused } = progress();
    assert.equal(is_paused, false);
    assert.equal(waiting + failed, 2);
    assert.equal(waiting, stop === "pause" ? 2 : 1);
  });
}

test("a pause with more to send is one, also while one is being sent", async (t) => {
  const { id, service, progress, send } = await followedBatch(t, 2);
  send();
  service.pause(id);
  assert.equal(progress().is_paused, true);
});

test("tells the app what Messages changed later", async (t) => {
  const { fixture, outbox, progress, send } = await followedBatch(t, 3);
  const chat = fixture.chat({ identifier: ANA, members: [] });
  const settle = (outcome: "sent" | "unconfirmed", columns: object) => {
    const row = fixture.message({
      text: "hola",
      chat,
      columns: { is_from_me: 1, ...columns },
    });
    const guid = fixture.db
      .prepare("SELECT guid FROM message WHERE ROWID = ?")
      .get(row)?.guid as string;
    outbox.settle(send(), "me", { outcome, service: null, guid }, 10);
    return row;
  };
  const change = (row: number, column: string) =>
    fixture.db
      .prepare(`UPDATE message SET ${column} = 1 WHERE ROWID = ?`)
      .run(row);
  const first = settle("sent", { is_sent: 1 });
  const second = settle("unconfirmed", {});
  assert.deepEqual([progress().sent, progress().unclear], [1, 1]);
  change(first, "error");
  change(second, "is_delivered");
  assert.deepEqual([progress().sent, progress().unclear], [1, 1]);
  change(first, "is_delivered");
  assert.deepEqual([progress().sent, progress().unclear], [2, 0]);
});

test("a text whose lata stopped doesn't look like it is still going", async (t) => {
  const { outbox, progress, pass } = await followedBatch(t, 3);
  // One was handed to Messages, and one never got that far.
  const asked = outbox.claim("me", 0, 10);
  assert.ok(asked);
  outbox.begin(asked, "me", 0, 0);
  assert.ok(outbox.claim("me", 0, 10));
  assert.deepEqual([progress().waiting, progress().unclear], [3, 0]);
  pass(2 * MINUTE_MS);
  // The Mac may have been asleep, so the first few times it isn't certain.
  for (let i = 0; i < 5; i++) assert.equal(progress().waiting, 3);
  assert.deepEqual([progress().waiting, progress().unclear], [2, 1]);
  pass(25 * HOUR_MS);
  const { waiting, unclear, failed } = progress();
  assert.deepEqual([waiting, unclear, failed], [0, 1, 2]);
});

test("a text still being sent after the Mac was asleep isn't given up on", async (t) => {
  const { outbox, progress, pass, send } = await followedBatch(t, 1);
  const item = send();
  for (let i = 0; i < 3; i++) {
    pass(HOUR_MS);
    for (let j = 0; j < 4; j++) assert.equal(progress().waiting, 1);
    // The process that sends it wakes up too.
    outbox.touch(item, "me");
    assert.equal(progress().waiting, 1);
  }
  outbox.settle(
    item,
    "me",
    { outcome: "delivered", service: null, guid: null },
    3,
  );
  assert.deepEqual([progress().waiting, progress().sent], [0, 1]);
});

test("reads Messages once for a whole batch, and does without it", () => {
  const texts = ["a", "b", "c"].map((guid) => ({
    guid,
    state: "sent" as const,
  }));
  let reads = 0;
  const locked = {
    read: () => {
      reads += 1;
      throw new Error("locked");
    },
  } as unknown as ChatDb;
  assert.deepEqual(currentStates(locked, texts), ["sent", "sent", "sent"]);
  assert.equal(reads, 1);
  // Nothing about these can change.
  currentStates(locked, [
    { guid: "a", state: "delivered" },
    { guid: null, state: "queued" },
  ]);
  assert.equal(reads, 1);
});

test("texts that expired unsent count as failed, even if no lata ran", async (t) => {
  const { progress, pass } = await followedBatch(t, 2);
  pass(25 * HOUR_MS);
  const { failed, waiting } = progress();
  assert.deepEqual([failed, waiting], [2, 0]);
});

test("a cancelled or replaced batch has no progress", async (t) => {
  const { phones, ask, answer, tell } = setUp(t);
  pairedPhone(phones);
  const first = await ask("one");
  const second = await ask("two", first.id);
  answer(second.push.id, cancel(second.push.key));
  for (const { push } of [first, second]) {
    assert.deepEqual(tell(push.id, askProgress(push.key)), {
      result: "gone",
    });
  }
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
    newPairing({ page: PAGE, host: HOST }, Date.now(), phones.keysToKeep())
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

test("once the phone is removed, the user can only approve on the Mac", async (t) => {
  const { phones, ask, service, pushes, results } = setUp(t);
  pairedPhone(phones);
  results.push("failed");
  const { id } = await ask();
  assert.equal(phones.remove(), true);
  assert.equal(await service.askOnPhone(id), true);
  assert.equal(pushes.length, 1);
  assert.equal(service.status(id).approval_push, undefined);
  service.approve(id);
  assert.equal(service.status(id).state, "queued");
});

test("tells the agent what the user can do", async (t) => {
  const { phones, service, results } = setUp(t);
  pairedPhone(phones);
  results.push("gone", "sent");
  const server = new McpServer({ name: "test", version: "0" });
  registerSendTools(server, service, {
    texts: createTexts(["en"]),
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
  assert.match(gone.help, /phone -- connect/);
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
  // Nor can the app itself, by asking how an earlier batch is going.
  const askAbout = (batch: string) =>
    client.request(
      {
        method: "approval/progress",
        params: { id: batch, question: askProgress(push.key) },
      },
      schema,
    );
  for (let i = 0; i < 30; i++) {
    assert.equal((await askAbout("A".repeat(43))).result, "gone");
  }
  assert.equal((await askAbout("A".repeat(43))).result, "try_again");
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
  assert.match(log, /approval\/progress: 1 gone/);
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

test("a slow notification doesn't hold up the answer to the agent", async (t) => {
  const { config, phones, outbox } = setUp(t);
  pairedPhone(phones);
  const context = createContext(config);
  t.after(() => context.chatDb.close());
  const push = Promise.withResolvers<PushResult>();
  const service = new SendService({
    outbox,
    policy: new SendPolicy(config, context, new Recipients(config)),
    context,
    config,
    phones,
    push: () => push.promise,
    isRemote: true,
  });
  const server = new McpServer({ name: "test", version: "0" });
  registerSendTools(server, service, {
    texts: createTexts(["en"]),
    respond: async (_, run) => ({
      content: [{ type: "text", text: JSON.stringify(await run()) }],
    }),
    ask: async () => null,
    isRemote: true,
    timing: { askMs: 20, waitMs: 20 },
  });
  const client = new Client({ name: "test", version: "0" });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  t.after(() => client.close());
  const result = await client.callTool({
    name: "send_message",
    arguments: { to: ANA, text: "hola", request_id: "1" },
  });
  const status = JSON.parse((result.content as [{ text: string }])[0].text);
  assert.equal(status.state, "waiting_for_approval");
  assert.equal(status.approval_push, "pending");
  push.resolve("sent");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(service.status(status.send_id).approval_push, "sent");
});

test("a test leaves out an account that lata can't read", (t) => {
  const { phones } = setUp(t);
  pairedPhone(phones);
  const phone = phones.paired();
  assert.ok(phone);
  const account = { name: "Sam", addresses: [] };
  const message = testMessage(phone, "en", account, 1000);
  assert.deepEqual(message.account, account);
  assert.equal(message.at, 1000);
  assert.ok(!("account" in testMessage(phone, "en", "unreadable", 1)));
  // The user no longer has a card, so the phone has to forget it.
  assert.equal(testMessage(phone, "en", "missing", 1).account, null);
});

test("tests go forward in time, whatever the clock or the phone does", (t) => {
  const { phones, config } = setUp(t);
  pairedPhone(phones);
  assert.equal(phones.nextTest(5000), 5000);
  // The clock was fast, and then set right.
  assert.equal(phones.nextTest(1000), 5001);
  phones.disconnect(phones.paired()?.id ?? "");
  pairedPhone(phones);
  assert.equal(phones.nextTest(1000), 5002);
  phones.remove();
  pairedPhone(phones);
  // Also for a process that has just started.
  assert.equal(new PhoneStore(config.phonePath).nextTest(1000), 5003);
  assert.equal(phones.nextTest(9000), 9000);
  assert.ok(phones.paired());
});

test("connects with either name of the command, but only in a terminal", (t) => {
  const { fixture } = setUp(t);
  const path = join(fixture.dir, "phone.json");
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["src/phone-cli.ts", ...args], {
      env: { ...process.env, ...fixture.env, LATA_PHONE_FILE: path },
      encoding: "utf8",
    });
  for (const command of ["connect", "pair"]) {
    const { status, stderr } = run(command, HOST);
    assert.equal(status, 1);
    assert.match(stderr, /Run this yourself, in a terminal/);
  }
  const { status, stderr } = run("link", HOST);
  assert.equal(status, 2);
  assert.match(stderr, /phone -- connect/);
  assert.match(run("status").stderr, /No phone is connected/);

  // It never leaves the Mac, because this isn't Apple's address.
  pairedPhone(new PhoneStore(path));
  const saved = readFileSync(path, "utf8");
  const elsewhere = saved.replace(
    /"https:[^"]*apple[^"]*"/,
    '"https://x.test"',
  );
  assert.notEqual(elsewhere, saved);
  writeFileSync(path, elsewhere);
  // The test is tried whatever Contacts says, and then says what is missing.
  const contactsSay = () => run("test").stdout;
  assert.match(contactsSay(), /refused.*\n.*Make This My Card/);
  assert.ok(JSON.parse(readFileSync(path, "utf8")).tested_at > 0);
  fixture.contacts("a", [{ first: "Sam", isUser: true }]);
  assert.doesNotMatch(contactsSay(), /whose account|Sam/);
  // Its card alone would replace the whole one that the phone may have.
  fixture.contacts("b", [{ first: "Sam", isUser: true }]);
  const card = join(fixture.addressBookDir, "Sources/a/AddressBook-v22.abcddb");
  writeFileSync(card, "not a database ".repeat(100));
  assert.match(contactsSay(), /refused.*\n.*Full Disk Access/);
});
