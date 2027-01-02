import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { RemoteAccess } from "../src/access.ts";
import { CertificateAlert } from "../src/certificate-alert.ts";
import { loadConfig } from "../src/config.ts";
import { createContext } from "../src/context.ts";
import type { Dialog, ShowDialog } from "../src/dialog.ts";
import { createTexts } from "../src/i18n.ts";
import { createSends } from "../src/send/create.ts";
import { Outbox } from "../src/send/outbox.ts";
import { SendWorker } from "../src/send/worker.ts";
import { Fixture } from "./fixtures/build-db.ts";

const HOUR_MS = 60 * 60 * 1000;
const ANA = "+15550100001";

function setUp(t: TestContext) {
  const fixture = new Fixture();
  t.after(() => fixture.cleanup());
  const path = fixture.accessPath;
  const access = new RemoteAccess(path, fixture.host);
  const clock = { now: Date.parse("2027-01-01T00:00:00Z") };
  const logs: string[] = [];
  const shown: Dialog[] = [];
  /** Whether the next dialogs open, and how to press a button in the last. */
  const mac = { opens: true, press: (_button: string | null) => {} };
  const show: ShowDialog = (dialog) => {
    shown.push(dialog);
    const answer = Promise.withResolvers<string | null>();
    mac.press = answer.resolve;
    if (!mac.opens) answer.resolve(null);
    return { opened: Promise.resolve(mac.opens), answer: answer.promise };
  };
  const calls = { cancelled: 0 };
  const cancelRemote = () => {
    // By then, nothing can be added.
    assert.ok(!access.isOn());
    calls.cancelled += 1;
    return 2;
  };
  const create = (cancel = cancelRemote) =>
    new CertificateAlert({
      access,
      cancelRemote: cancel,
      show,
      texts: createTexts(["en"]),
      log: (text) => logs.push(text),
      now: () => clock.now,
    });
  const press = async (button: string | null) => {
    mac.press(button);
    await new Promise(setImmediate);
  };
  return {
    fixture,
    path,
    access,
    clock,
    logs,
    shown,
    mac,
    calls,
    cancelRemote,
    create,
    press,
  };
}

test("the dialog's button pauses access, and says so", async (t) => {
  const { create, access, shown, press, calls } = setUp(t);
  const alert = create();
  assert.equal(await alert.alert(), "shown");
  assert.match(shown[0]?.message ?? "", /npm run certificates/);
  assert.deepEqual(shown[0]?.buttons, ["Pause access", "Not now"]);
  assert.ok(access.isOn());
  await press("Pause access");
  assert.ok(!access.isOn());
  assert.equal(calls.cancelled, 1);
  assert.match(shown[1]?.message ?? "", /^Access is paused.*-- resume$/s);
  // There is nothing left to pause.
  assert.equal(await alert.alert(), "refused");
  assert.equal(shown.length, 2);
});

test("any other answer changes nothing", async (t) => {
  const { create, access, press, calls, shown } = setUp(t);
  const alert = create();
  for (const button of ["Not now", null]) {
    assert.equal(await alert.alert(), "shown");
    await press(button);
  }
  assert.ok(access.isOn());
  assert.equal(calls.cancelled, 0);
  assert.equal(shown.length, 2);
});

test("never says that access is paused when it isn't", async (t) => {
  const { create, access, press, shown, path, calls } = setUp(t);
  const alert = create();
  await alert.alert();
  const folder = dirname(path);
  chmodSync(folder, 0o500);
  try {
    await press("Pause access");
  } finally {
    chmodSync(folder, 0o700);
  }
  assert.ok(access.isOn());
  assert.equal(calls.cancelled, 0);
  assert.match(shown[1]?.message ?? "", /could not be paused.*remote -- pause/);
});

test("pauses even if what it did can't be shown", async (t) => {
  for (const second of ["doesn't open", "throws"]) {
    const { access, logs } = setUp(t);
    let shown = 0;
    const alert = new CertificateAlert({
      access,
      cancelRemote: () => 0,
      show: () => {
        shown += 1;
        if (shown === 1) {
          const answer = Promise.resolve("Pause access");
          return { opened: Promise.resolve(true), answer };
        }
        if (second === "throws") throw new Error("too many open files");
        return {
          opened: Promise.resolve(false),
          answer: Promise.resolve(null),
        };
      },
      texts: createTexts(["en"]),
      log: (text) => logs.push(text),
    });
    await alert.alert();
    await new Promise(setImmediate);
    assert.equal(shown, 2);
    assert.ok(!access.isOn());
    assert.match(logs.at(-1) ?? "", /could not show what pausing did/);
  }
});

test("says so if texts may still go out after pausing", async (t) => {
  const { create, access, press, shown, logs } = setUp(t);
  const alert = create(() => {
    throw new Error("locked");
  });
  await alert.alert();
  await press("Pause access");
  assert.ok(!access.isOn());
  const { message = "" } = shown[1] ?? {};
  assert.match(message, /may still go out.*outbox -- stop.*is paused/s);
  assert.match(logs.at(-1) ?? "", /could not cancel texts/);
});

test("pausing works without a valid file, and still cancels", (t) => {
  const { access, path, calls, cancelRemote } = setUp(t);
  writeFileSync(path, "damaged");
  assert.deepEqual(access.state(), {
    onFor: null,
    id: "",
    isReadable: false,
  });
  assert.equal(access.pause(cancelRemote), 2);
  rmSync(path);
  assert.deepEqual(access.state(), { onFor: null, id: "", isReadable: true });
  assert.equal(access.pause(cancelRemote), 2);
  assert.equal(calls.cancelled, 2);
  assert.ok(!access.isOn());
});

test("resuming replaces any file, or leaves access off", (t) => {
  const { access, path, fixture } = setUp(t);
  const contents = ["damaged", '{"on_for":null,"alerts":[1]}', undefined];
  for (const content of contents) {
    if (content === undefined) rmSync(path);
    else writeFileSync(path, content);
    access.resume(fixture.host);
    assert.ok(access.isOn());
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).alerts, []);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
  rmSync(path);
  mkdirSync(path);
  assert.throws(() => access.resume(fixture.host), /Cannot write/);
  assert.ok(!access.isOn());
});

test("access is on only for the hostname that was checked", (t) => {
  const { access, path, fixture, cancelRemote } = setUp(t);
  const other = new RemoteAccess(path, "other.example.test");
  const unknown = new RemoteAccess(path, null);
  access.resume(fixture.host.toUpperCase());
  const areOn = () => [access, other, unknown].map((each) => each.isOn());
  assert.deepEqual(areOn(), [true, false, false]);
  // Checking another one ends it for the first.
  access.resume("other.example.test");
  assert.deepEqual(areOn(), [false, true, false]);
  // The command doesn't know which one hilo serves, and pauses any.
  chmodSync(dirname(path), 0o500);
  try {
    assert.throws(() => unknown.pause(cancelRemote), /Cannot write/);
  } finally {
    chmodSync(dirname(path), 0o700);
  }
  unknown.pause(cancelRemote);
  assert.deepEqual(areOn(), [false, false, false]);
});

test("a damaged file's error names hilo's command, and not deleting it", (t) => {
  const { access, path } = setUp(t);
  writeFileSync(path, "damaged");
  assert.throws(
    () => access.alerts(0),
    ({ message }: Error) =>
      message.includes("npm run access -- resume") && !/delete/.test(message),
  );
});

test("alerts at most three times in a day, also across restarts", async (t) => {
  const { create, clock, press, shown } = setUp(t);
  const alert = create();
  for (let i = 0; i < 3; i++) {
    assert.equal(await alert.alert(), "shown");
    await press("Not now");
    clock.now += HOUR_MS;
  }
  assert.equal(await alert.alert(), "refused");
  assert.equal(await create().alert(), "refused");
  assert.equal(shown.length, 3);
  // The first one is a day old now.
  clock.now += 21 * HOUR_MS;
  assert.equal(await create().alert(), "shown");
  assert.equal(await create().alert(), "refused");
  // The clock was wrong before, so those times mean nothing.
  clock.now -= 90 * 24 * HOUR_MS;
  assert.equal(await create().alert(), "shown");
});

test("the limit holds even if it can't be saved", async (t) => {
  const { create, path, press, logs, clock } = setUp(t);
  const alert = create();
  chmodSync(dirname(path), 0o500);
  try {
    for (const expected of ["shown", "shown", "shown", "refused"]) {
      assert.equal(await alert.alert(), expected);
      await press(null);
      clock.now += HOUR_MS;
    }
  } finally {
    chmodSync(dirname(path), 0o700);
  }
  assert.match(logs[0] ?? "", /could not save/);
});

test("shows an alert again after a restart, until the user answers it", async (t) => {
  const { create, clock, press, shown, access, fixture, path } = setUp(t);
  const restart = async () => {
    shown.length = 0;
    await create().reopen();
    return shown.length;
  };
  assert.equal(await restart(), 0);
  assert.equal(await create().alert(), "shown");
  clock.now += HOUR_MS;
  // Closing by itself isn't an answer. Each one counts toward the limit.
  for (let i = 0; i < 2; i++) {
    assert.equal(await restart(), 1);
    await press(null);
  }
  assert.equal(access.alerts(clock.now).length, 3);
  assert.equal(await restart(), 0);
  clock.now += 23 * HOUR_MS;
  assert.equal(await restart(), 1);
  await press("Not now");
  assert.equal(await restart(), 0);
  // hilo sends a new one after a day.
  await create().alert();
  clock.now += 25 * HOUR_MS;
  assert.equal(await restart(), 0);
  // There is nothing to pause, or the user has looked at the certificates.
  await create().alert();
  access.pause(() => 0);
  assert.equal(await restart(), 0);
  access.resume(fixture.host);
  assert.equal(await restart(), 0);
  writeFileSync(path, "damaged");
  assert.equal(await restart(), 0);
});

test("an answer that comes before lata knows that the dialog opened counts", async (t) => {
  const { access, clock } = setUp(t);
  const opened = Promise.withResolvers<boolean>();
  const alert = new CertificateAlert({
    access,
    cancelRemote: () => 0,
    show: () => ({
      opened: opened.promise,
      answer: Promise.resolve("Not now"),
    }),
    texts: createTexts(["en"]),
    log: () => {},
    now: () => clock.now,
  });
  const outcome = alert.alert();
  await new Promise(setImmediate);
  opened.resolve(true);
  assert.equal(await outcome, "shown");
  assert.ok(access.isOn());
  assert.equal(access.isUnanswered(clock.now), false);
});

test("pausing replaces a file that could be readable again later", (t) => {
  const { access, path, fixture } = setUp(t);
  access.resume(fixture.host);
  const on = readFileSync(path, "utf8");
  chmodSync(path, 0o000);
  assert.ok(!access.isOn());
  chmodSync(dirname(path), 0o500);
  try {
    assert.throws(() => access.pause(() => 0), /Cannot write/);
  } finally {
    chmodSync(dirname(path), 0o700);
  }
  access.pause(() => 0);
  assert.deepEqual(access.state(), { onFor: null, id: "", isReadable: true });
  assert.notEqual(readFileSync(path, "utf8"), on);
});

test("a pause also ends what an earlier version saved", (t) => {
  const { fixture, access } = setUp(t);
  const { outboxPath } = loadConfig(fixture.env);
  const outbox = new Outbox(outboxPath);
  t.after(() => outbox.close());
  const add = () =>
    outbox.add({
      key: randomUUID(),
      items: [{ target: { kind: "person", handle: ANA }, text: "hi" }],
      isFree: true,
      freePerHour: 10,
      isRemote: true,
    }).id;
  const ask = () => {
    const id = randomUUID();
    outbox.startSenderPush(
      { sender: ANA, phone: "phone", isRemote: true, isKnown: () => true },
      () => ({
        sealed: { id, key: "key", sealed: new Uint8Array(1) },
        cancelProof: "proof",
        resultKey: "key",
      }),
    );
    return id;
  };
  const forget = () => {
    const db = new DatabaseSync(outboxPath);
    db.exec("DELETE FROM remote_access; DELETE FROM asked_access");
    db.close();
  };
  for (const cancel of [
    () => access.pause(() => outbox.cancelRemote()),
    () => outbox.cancelRemote("another"),
  ]) {
    const [text, asked] = [add(), ask()];
    forget();
    assert.equal(cancel(), 1);
    assert.equal(outbox.get(text).items[0]?.state, "cancelled");
    assert.equal(outbox.pushedSender(asked), null);
  }
  add();
  forget();
  assert.equal(outbox.cancelRemoteTexts(), 1);
});

test("no lata sends what a cloud agent asked for before a pause", async (t) => {
  const { fixture, access, path } = setUp(t);
  const outbox = new Outbox(loadConfig(fixture.env).outboxPath);
  t.after(() => outbox.close());
  access.resume(fixture.host);
  const add = (key: string, isRemote = true) =>
    outbox.add({
      key,
      items: [{ target: { kind: "person", handle: ANA }, text: key }],
      isFree: true,
      freePerHour: 10,
      isRemote,
      check: isRemote ? () => access.check() : undefined,
    });
  // As a lata on the Mac does, which cancels nothing.
  const local = new RemoteAccess(path, null);
  const claim = () => outbox.claim("local", 0, 3, local.idForAny())?.text;
  add("first");
  assert.equal(claim(), "first");
  add("old");
  local.pause(() => 0);
  assert.equal(claim(), undefined);
  add("from the Mac", false);
  assert.equal(claim(), "from the Mac");
  access.resume(fixture.host);
  assert.equal(claim(), undefined);
  add("new");
  assert.equal(claim(), "new");
  assert.equal(claim(), undefined);
});

test("a pause that hilo's lata never saw still cancels what came before it", async (t) => {
  const { fixture, access, path } = setUp(t);
  const outbox = new Outbox(loadConfig(fixture.env).outboxPath);
  t.after(() => outbox.close());
  const add = (key: string, isRemote = true) =>
    outbox.add({
      key,
      items: [{ target: { kind: "person", handle: ANA }, text: key }],
      isFree: true,
      freePerHour: 10,
      isRemote,
      check: isRemote ? () => access.check() : undefined,
    }).id;
  const stateOf = (id: string) => outbox.get(id).items[0]?.state;
  const cancelOld = (by = access) =>
    by.cancelOld((keep) => outbox.cancelRemote(keep));
  cancelOld();
  const ask = (sender: string) => {
    const id = randomUUID();
    const isKnown = () => true;
    const check = () => access.check();
    outbox.startSenderPush(
      { sender, phone: "phone", isRemote: true, isKnown, check },
      () => ({
        sealed: { id, key: "key", sealed: new Uint8Array(1) },
        cancelProof: "proof",
        resultKey: "key",
      }),
    );
    return id;
  };
  const asked = ask(ANA);
  const old = add("old");
  const local = add("local", false);
  // Turning it on again without a pause cancels nothing.
  access.resume(fixture.host);
  assert.equal(cancelOld(), 0);
  access.pause(() => 0);
  access.resume(fixture.host);
  const later = add("later");
  const askedLater = ask("+15550100002");
  assert.equal(cancelOld(), 1);
  assert.equal(outbox.pushedSender(asked), null);
  assert.ok(outbox.pushedSender(askedLater));
  assert.equal(cancelOld(), 0);
  // Also if it wasn't running then.
  assert.equal(cancelOld(new RemoteAccess(path, fixture.host)), 0);
  assert.deepEqual([old, local, later].map(stateOf), [
    "cancelled",
    "queued",
    "queued",
  ]);
});

test("opens one dialog at a time, and counts only those that opened", async (t) => {
  const { create, mac, press, shown, access, clock } = setUp(t);
  const alert = create();
  mac.opens = false;
  for (let i = 0; i < 5; i++) assert.equal(await alert.alert(), "failed");
  await new Promise(setImmediate);
  assert.deepEqual(access.alerts(clock.now), []);
  mac.opens = true;
  shown.length = 0;
  assert.deepEqual(await Promise.all([alert.alert(), alert.alert()]), [
    "shown",
    "already open",
  ]);
  assert.equal(await alert.alert(), "already open");
  assert.equal(shown.length, 1);
  await press(null);
  assert.equal(await alert.alert(), "shown");
});

test("a send that is already under way doesn't get past a pause", (t) => {
  const { fixture, access } = setUp(t);
  const config = loadConfig(fixture.env);
  const context = createContext(config);
  const { service, outbox } = createSends(config, context, {
    isRemote: true,
    check: () => access.check(),
  });
  t.after(() => {
    outbox.close();
    context.chatDb.close();
  });
  const texts = [{ to: ANA, text: "hi" }];
  service.submit("1", texts);
  access.pause(() => outbox.cancelRemote());
  assert.throws(() => service.submit("2", texts), /turned off remote access/);
  assert.deepEqual(outbox.open(), []);
  access.resume(fixture.host);
  service.submit("3", texts);
  assert.equal(outbox.open().length, 1);
});

test("a pause ends what cloud agents asked about a sender, and nothing from the Mac", (t) => {
  const { fixture, access } = setUp(t);
  const outbox = new Outbox(loadConfig(fixture.env).outboxPath);
  t.after(() => outbox.close());
  const ask = (isRemote: boolean) => {
    const id = randomUUID();
    outbox.startSenderPush(
      {
        sender: ANA,
        phone: "phone",
        isRemote,
        isKnown: () => false,
        check: isRemote ? () => access.check() : undefined,
      },
      () => ({
        sealed: { id, key: "key", sealed: new Uint8Array(1) },
        cancelProof: "proof",
        resultKey: "key",
      }),
    );
    return id;
  };
  const remote = ask(true);
  // Turning off only sending leaves it, because agents can still ask.
  outbox.cancelRemoteTexts();
  assert.ok(outbox.pushedSender(remote));
  // No text was cancelled.
  assert.equal(
    access.pause(() => outbox.cancelRemote()),
    0,
  );
  assert.equal(outbox.pushedSender(remote), null);
  assert.equal(
    outbox.answerSender(remote, "approve", () => assert.fail("allowed")),
    false,
  );
  // One that was already under way.
  assert.throws(() => ask(true), /turned off remote access/);
  const local = ask(false);
  outbox.cancelRemote();
  assert.ok(outbox.pushedSender(local));
});

test("hilo's lata sends nothing remote after a pause that had another outbox", async (t) => {
  const { fixture, access, path } = setUp(t);
  const config = loadConfig(fixture.env);
  const context = createContext(config);
  const outbox = new Outbox(config.outboxPath);
  const other = new Outbox(join(fixture.dir, "other.db"));
  const add = (key: string, isRemote: boolean) =>
    outbox.add({
      key,
      items: [{ target: { kind: "person", handle: ANA }, text: key }],
      isFree: true,
      freePerHour: 10,
      isRemote,
    }).id;
  const remote = [add("remote 1", true), add("remote 2", true)];
  const local = add("local", false);
  // As the command does, in another process with other settings.
  const command = new RemoteAccess(path, null);
  assert.equal(
    command.pause(() => other.cancelRemote()),
    0,
  );
  const stateOf = (id: string) => outbox.get(id).items[0]?.state;
  assert.deepEqual(remote.map(stateOf), ["queued", "queued"]);

  const sent: string[] = [];
  const problem = { isLocked: true };
  const worker = new SendWorker({
    access: () => access.id(),
    outbox,
    chatDb: context.chatDb,
    send: async ({ text }) => {
      sent.push(text);
      return "unclear";
    },
    config: { ...config, sendGapSeconds: [0.001, 0.001] },
    timing: { idleMs: 5, checkMs: 5, resultMs: 20, problemMs: 20 },
    prepare: () =>
      access.cancelOld((keep) => {
        if (problem.isLocked) throw new Error("locked");
        return outbox.cancelRemote(keep);
      }),
    log: () => {},
  });
  worker.start(new PassThrough());
  t.after(async () => {
    await worker.stop();
    for (const each of [outbox, other, context.chatDb]) each.close();
  });
  // Until it can cancel, it sends nothing at all.
  await sleep(50);
  assert.deepEqual(sent, []);
  problem.isLocked = false;
  while (stateOf(local) === "queued" || stateOf(local) === "sending") {
    await sleep(5);
  }
  assert.ok(sent.every((text) => text === "local") && sent.length > 0);
  assert.deepEqual(remote.map(stateOf), ["cancelled", "cancelled"]);

  // Once access is on again, and then off, it cancels again.
  access.resume(fixture.host);
  await sleep(50);
  assert.equal(
    access.cancelOld(() => assert.fail("dealt with already")),
    0,
  );
  command.pause(() => 0);
  assert.equal(
    access.cancelOld(() => 3),
    3,
  );
  assert.equal(
    access.cancelOld(() => assert.fail("already done")),
    0,
  );
});

test("a test database never uses the real permission", (t) => {
  const { fixture, path } = setUp(t);
  assert.equal(loadConfig(fixture.env).accessPath, path);
  const { accessPath } = loadConfig({});
  assert.match(accessPath, /Application Support\/lata\/remote-access\.json$/);
});
