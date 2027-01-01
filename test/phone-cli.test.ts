import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { type Phone, PhoneStore } from "../src/phone/store.ts";
import { fakePhone, HOST, pairedPhone } from "./fake-phone.ts";
import { Fixture } from "./fixtures/build-db.ts";

// Runs the command in a terminal of its own, which macOS's `script` makes.
// fake-push.ts takes Apple's place, so nothing leaves the Mac.

/** `script` takes other arguments elsewhere. */
const skip = process.platform !== "darwin";
const WAIT_MS = 10_000;

function connect(
  t: TestContext,
  prepare?: (phones: PhoneStore) => void,
  pushMs = 0,
) {
  const fixture = new Fixture();
  const path = join(fixture.dir, "phone.json");
  const pushFile = join(fixture.dir, "pushes");
  const phones = new PhoneStore(path);
  prepare?.(phones);
  // `script` can't read from the socket that Node would give it, so `cat` makes
  // that a pipe.
  const child = spawn(
    "/bin/sh",
    [
      "-c",
      'cat | /usr/bin/script -q /dev/null "$@"',
      "sh",
      process.execPath,
      "--import",
      "./test/fake-push.ts",
      "src/phone-cli.ts",
      "connect",
      HOST,
    ],
    {
      env: {
        ...process.env,
        ...fixture.env,
        LATA_PHONE_FILE: path,
        FAKE_PUSH_FILE: pushFile,
        FAKE_PUSH_MS: String(pushMs),
      },
    },
  );
  let output = "";
  child.stdout.on("data", (data) => {
    output += data;
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  const exit = () => {
    child.stdin.end();
    return closed;
  };
  t.after(async () => {
    // Ends the command too, if a test failed before it did.
    if (child.exitCode === null) child.stdin.write("\x03");
    await exit();
    fixture.cleanup();
  });
  /** `after` is what must come before it, if it was said more than once. */
  const says = async (text: string, after = "") => {
    const deadline = Date.now() + WAIT_MS;
    const isSaid = () => {
      const all = stripVTControlCharacters(output);
      const start = after ? all.lastIndexOf(after) : 0;
      return start !== -1 && all.slice(start).includes(text);
    };
    while (!isSaid()) {
      assert.ok(Date.now() < deadline, `Never said: ${text}\n${output}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  return {
    phones,
    exit,
    says,
    output: () => stripVTControlCharacters(output),
    lock: () => writeFileSync(`${path}.lock`, ""),
    type: (text: string) => child.stdin.write(text),
    /** What this phone was sent, the latest last. */
    received({ details, openPush }: ReturnType<typeof fakePhone>) {
      const text = existsSync(pushFile) ? readFileSync(pushFile, "utf8") : "";
      return text
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line))
        .filter(({ endpoint }) => endpoint === details.subscription.endpoint)
        .map(({ body }) => openPush(Buffer.from(body, "base64url")));
    },
    /** Without an address at Apple, no code arrives. */
    scan({ details } = fakePhone(), endpoint = "https://x.test/") {
      const pending = phones.pending();
      assert.ok(pending);
      details.subscription.endpoint = endpoint;
      const phone: Phone = { ...pending, ...details, paired_at: 0 };
      assert.equal(phones.offer(phone), "waiting");
    },
  };
}

test("typing survives a warning, and three wrong codes end it", {
  skip,
}, async (t) => {
  const { phones, exit, says, type, scan } = connect(t);
  await says("Waiting for the phone");
  scan();
  await says("Couldn't send a code");
  type("12");
  await says("Code: 12");
  scan();
  await says("Another phone used this QR code too");
  // What was typed is shown again below the warning, and still counts.
  await says("Code: 12", "Another phone used");
  type("345\r");
  await says("The code has 6 digits");
  type("000000\r");
  await says("2 more tries");
  type("000000\r");
  await says("1 more try.");
  type("000000\r");
  await says("Too many wrong codes. Nothing changed.");
  await exit();
  assert.equal(phones.pending(), null);
  assert.equal(phones.paired(), null);
});

test("the right code connects that phone, and the other hears that it stopped", {
  skip,
}, async (t) => {
  const { phones, exit, says, type, scan, received } = connect(t);
  await says("Waiting for the phone");
  const [other, own] = [fakePhone(), fakePhone()];
  scan(other, "https://web.push.apple.com/other");
  await says("Sent a code to the phone");
  scan(own, "https://web.push.apple.com/own");
  await says("Sent a code to the phone", "Another phone used");
  const [{ code, pairing }] = received(own);
  type(`${code}\r`);
  await says("Sent a test notification");
  await exit();
  assert.equal(phones.paired()?.credential.id, own.credential);
  const [, ...ownRest] = received(own);
  assert.deepEqual(
    ownRest.map(({ test, disconnect }) => [test, disconnect.id]),
    [[true, pairing]],
  );
  const [, ...otherRest] = received(other);
  assert.deepEqual(
    otherRest.map(({ stopped, another, pairing }) => [
      stopped,
      another,
      pairing,
    ]),
    [[true, true, pairing]],
  );
});

for (const isEarly of [true, false]) {
  test(`Ctrl-C after a code still tells the other phones: ${isEarly ? "at once" : "during the test"}`, {
    skip,
  }, async (t) => {
    const { phones, exit, says, type, scan, received } = connect(
      t,
      () => {},
      800,
    );
    await says("Waiting for the phone");
    const [other, wrong] = [fakePhone(), fakePhone()];
    scan(other, "https://web.push.apple.com/other");
    await says("Sent a code to the phone");
    scan(wrong, "https://web.push.apple.com/wrong");
    await says("Sent a code to the phone", "Another phone used");
    type(`${received(wrong)[0].code}\r`);
    if (!isEarly) await says("Connected. lata");
    type("\x03");
    await says("Stopped, but the phone is connected");
    // Closing its terminal would end the command.
    const deadline = Date.now() + WAIT_MS;
    while (received(other).length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await exit();
    assert.equal(phones.paired()?.credential.id, wrong.credential);
    assert.equal(received(other)[1]?.another, true);
  });
}

test("Ctrl-C stops it, before and after there is a code to type", {
  skip,
}, async (t) => {
  for (const isAsking of [false, true]) {
    const { phones, exit, says, output, type, scan } = connect(t);
    await says("Waiting for the phone");
    if (isAsking) {
      scan();
      await says("Couldn't send a code");
    }
    type("\x03");
    await says("Stopped. Nothing changed.");
    await exit();
    assert.equal(phones.pending(), null);
    assert.ok(!output().includes("in time"));
    assert.ok(!output().includes("connected already"));
  }
});

test("warns if the connected phone would lose its address", {
  skip,
}, async (t) => {
  const paired = (phones: PhoneStore) => {
    pairedPhone(phones);
    return phones.paired() as Phone;
  };
  const isWarned = connect(t, (phones) => {
    const { push_keys, subscription } = paired(phones);
    // Someone else's, for the same key.
    const endpoint = "https://web.push.apple.com/dead";
    phones.candidateGone({
      push_keys,
      subscription: { ...subscription, endpoint },
    } as Phone);
    assert.equal(phones.paired()?.is_gone, undefined);
  });
  await isWarned.says("finish connecting");
  isWarned.type("\x03");
  await isWarned.says("Stopped. If you scanned");
  await isWarned.exit();
  assert.ok(isWarned.phones.paired());

  const usual = connect(t, paired);
  await usual.says("A phone is connected already");
  usual.type("\x03");
  await usual.says("Stopped. Nothing changed.");
  await usual.exit();
  assert.ok(!usual.output().includes("finish connecting"));
});

test("Ctrl-C also stops it while the phone file is busy", {
  skip,
}, async (t) => {
  const { exit, says, type, lock } = connect(t);
  await says("Waiting for the phone");
  lock();
  type("\x03");
  await says("Stopped. Nothing changed.");
  await exit();
});
