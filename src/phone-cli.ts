// Lets the user choose the phone that approves sends:
//   npm run phone -- connect mac.example.com
//   npm run phone -- status
//   npm run phone -- test
//   npm run phone -- remove
import { clearLine, createInterface, cursorTo } from "node:readline";
import { loadConfig, parseHost } from "./config.ts";
import { AddressBook } from "./contacts/address-book.ts";
import { LataError } from "./errors.ts";
import { textsFor } from "./i18n.ts";
import { readAccount, testMessage } from "./phone/account.ts";
import { Connecting } from "./phone/connect.ts";
import { newPairing, pairingLink } from "./phone/pairing.ts";
import { type PushResult, sendPush } from "./phone/push.ts";
import { drawQr, qrSquares } from "./phone/qr.ts";
import { type Phone, PhoneStore } from "./phone/store.ts";

const USAGE =
  "Usage: npm run phone -- connect <hostname of your hilo> | status | test | remove";
const CHECK_MS = 500;

const config = loadConfig();
const phones = new PhoneStore(config.phonePath);

const RESULTS = {
  sent: "Sent a test notification. If it doesn't show up, check the app's settings on the phone, under Notifications.",
  failed: "The push service refused the test notification.",
  gone: "This phone doesn't get notifications any more. Connect it again.",
  unconfirmed:
    "Couldn't reach the push service, or it didn't answer. Check the Mac's connection.",
};

/** Why the app can't show whose account it is. The test still arrives. */
const NO_ACCOUNT = {
  missing:
    "The app can't show whose account this is, because Contacts doesn't say which card is yours. In Contacts on this Mac, select your card, then choose Card > Make This My Card, and run npm run phone -- test.",
  unreadable:
    "lata can't read all of Contacts, so it didn't send your name, numbers and emails. The app goes on showing what it has, if anything. Check that this app has Full Disk Access in System Settings > Privacy & Security, and that every account in Contacts works. Then restart this app, and run npm run phone -- test.",
};

async function sendTest(phone: Phone): Promise<PushResult> {
  const { language } = textsFor(config);
  const account = readAccount(
    new AddressBook(config.addressBookDir, config.defaultCountryCode),
  );
  const message = testMessage(phone, language, account, phones.nextTest());
  const result = await sendPush(phone, message);
  if (result === "gone") phones.markGone(phone.id);
  console.log(RESULTS[result]);
  if (typeof account === "string") console.log(NO_ACCOUNT[account]);
  if (result !== "sent") process.exitCode = 1;
  return result;
}

/** The user shouldn't wait long for the phones to hear that it stopped. */
const TELL_MS = 3000;
const tellStopped = (connecting: Connecting, connected: Phone | null = null) =>
  Promise.race([
    connecting.tellStopped(connected),
    new Promise((resolve) => setTimeout(resolve, TELL_MS)),
  ]);

const ANOTHER =
  "Another phone used this QR code too. Type only the code on your own phone.";
/** What became of a code. */
const CODE_RESULTS = {
  sent: "Sent a code to the phone. Type it here.",
  unconfirmed:
    "Couldn't tell whether the code reached the phone. If it did, type it here. Otherwise, ask for it again on the phone.",
  failed:
    "Couldn't send a code to the phone. Check the Mac's connection, then ask for the code again on the phone.",
  gone: "This phone doesn't get notifications any more. Press Ctrl-C, run this command again, and scan the new QR code.",
  too_often:
    "The phone has asked for its code too often, so lata won't send it again. Type the code if the phone shows it. Otherwise, press Ctrl-C and run this command again.",
};
/** Also if none was connected, because it may have disconnected itself. */
const CLEAN_UP =
  "What was approved on a phone before still counts. If it wasn't yours, or you lost it:\n1. To cancel all texts that haven't been sent yet, run npm run outbox -- stop.\n2. To check who is allowed, run npm run senders -- list and npm run recipients -- list. If you remove anyone, run npm run outbox -- stop again.";
const UNDO = "To undo that, run npm run phone -- remove.";
const NO_TEST =
  "The phone may not know yet that it is connected, and may still show the code. To tell it, run npm run phone -- test.";

const NOTHING = "Nothing changed.";
const REPLACES =
  "A phone is connected already. It stays connected until you type a code here. Then the phone that shows that code replaces it.";
/** With a new push key, a phone has to give up its address to connect again. */
const NEW_KEY =
  "This QR code replaces the key for notifications. If you scan it with the phone that is connected now, finish connecting, or that phone may stop getting notifications.";
const MAY_BE_SILENT =
  "If you scanned the QR code with the phone that was connected already, it may not get notifications any more, so connect it again.";

async function connect(host: string): Promise<void> {
  // A program could show the code to itself. This only makes it less easy.
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new LataError("Run this yourself, in a terminal.");
  }
  const current = phones.paired();
  const kept = phones.keysToKeep();
  const isConnected = current !== null && !current.is_gone;
  const isRisky = isConnected && kept === null;
  const pending = newPairing(
    { page: config.approvalPage, host: parseHost(host) },
    Date.now(),
    kept,
  );
  const link = pairingLink(pending);
  const squares = qrSquares(link);
  phones.expect(pending);
  const { language } = textsFor(config);
  const connecting = new Connecting(phones, pending, sendPush, language);
  console.log(
    squares
      ? `${drawQr(squares)}\n\nScan this with your iPhone's camera, and follow the steps there.`
      : `Open this on your iPhone, and follow the steps there:\n\n${link}`,
  );
  console.log(
    "The phone then shows a code to type here. The QR code works for 15 minutes. hilo must be running.\n\nWaiting for the phone. Press Ctrl-C to stop.",
  );
  if (isConnected) console.log(`\n${REPLACES}`);
  if (isRisky) console.log(`\n${NEW_KEY}`);
  const phone = await askForCode(connecting, isRisky ? MAY_BE_SILENT : NOTHING);
  let isStopped = false;
  // First, so that Ctrl-C can't end this before the rest has begun, which can
  // take a while. The other phones still have to hear of this, most of all if the
  // user typed the wrong code.
  process.once("SIGINT", async () => {
    isStopped = true;
    process.exitCode = 1;
    console.log(`\nStopped, but the phone is connected. ${UNDO}\n${NO_TEST}`);
    await telling;
    process.exit();
  });
  console.log("Connected. lata now asks you on this phone.");
  const telling = tellStopped(connecting, phone);
  // Only the test tells the phone.
  let result: PushResult | null = null;
  try {
    result = await sendTest(phone);
  } finally {
    await telling;
    // One that is gone can't get another test either, and has to connect again.
    const isKnown = result === "sent" || result === "gone";
    if (!isKnown && !isStopped) console.log(NO_TEST);
  }
}

/**
 * Until the user typed the code that their phone shows. `unfinished` is what to
 * say if they never do.
 */
async function askForCode(
  connecting: Connecting,
  unfinished: string,
): Promise<Phone> {
  const input = createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: "Code: ",
  });
  let isAsking = false;
  let phone: Phone | null = null;
  let isWrong = false;
  let isOver = false;
  let isCancelled = false;
  let failure: unknown = null;
  /** Keeps what the user has typed so far. */
  const say = (text: string) => {
    clearLine(process.stdout, 0);
    cursorTo(process.stdout, 0);
    console.log(text);
    if (isAsking) input.prompt(true);
  };
  const stop = () => {
    if (isOver) return;
    isOver = true;
    isCancelled = true;
    if (!phone) connecting.stop();
    console.log(
      phone
        ? `\nStopped, but the phone is connected. ${UNDO}\n${NO_TEST}`
        : `\nStopped. ${unfinished}`,
    );
  };
  // The first is Ctrl-C while it reads what the user types, and the second
  // Ctrl-D.
  input.once("SIGINT", stop);
  input.once("close", stop);
  process.once("SIGINT", stop);
  const enter = (line: string) => {
    const entered = connecting.enter(line);
    if (entered.result === "connected") phone = entered.phone;
    else if (entered.result === "unreadable") say("The code has 6 digits.");
    else if (entered.result === "wrong") {
      const { left } = entered;
      const tries = left === 1 ? "1 more try" : `${left} more tries`;
      say(`That isn't the code on your phone. You have ${tries}.`);
    } else if (entered.result === "too_many") isWrong = true;
  };
  input.on("line", (line) => {
    if (!isAsking || isOver || phone || isWrong) return;
    try {
      enter(line);
    } catch (error) {
      // Such as if the file is busy, and then the same code still works.
      if (error instanceof LataError) say(error.message);
      else failure = error;
    }
  });
  while (!phone && !failure && connecting.isWaiting()) {
    for (const { isAnother, result } of connecting.sendCodes()) {
      isAsking = true;
      if (isAnother) say(ANOTHER);
      // Not awaited, because the push service can take long to answer, and the
      // user may type a code meanwhile.
      result.then(
        (sent) => {
          if (!isOver && !phone && !isWrong) say(CODE_RESULTS[sent]);
        },
        (error) => {
          failure = error;
        },
      );
    }
    await new Promise((resolve) => setTimeout(resolve, CHECK_MS));
  }
  isOver = true;
  process.off("SIGINT", stop);
  input.off("close", stop);
  input.close();
  if (phone && !isCancelled) return phone;
  if (!phone) connecting.stop();
  await tellStopped(connecting, phone);
  if (isCancelled) process.exit(1);
  if (failure) throw failure;
  throw new LataError(
    isWrong
      ? `Too many wrong codes. ${unfinished} To try again, get a new QR code.`
      : `No phone was connected in time. ${unfinished}`,
  );
}

function paired(): Phone {
  const phone = phones.paired();
  if (!phone) throw new LataError("No phone is connected.");
  return phone;
}

async function run([command, host, ...rest]: string[]): Promise<boolean> {
  if (rest.length > 0) return false;
  // It was called "pair" before.
  const isConnect = command === "connect" || command === "pair";
  if (isConnect && host) await connect(host);
  else if (host !== undefined) return false;
  else if (command === "status") {
    const { host, page, paired_at } = paired();
    const date = new Date(paired_at).toLocaleString();
    console.log(
      `Phone connected ${date}, through ${host}, with the app from ${page}`,
    );
  } else if (command === "test") await sendTest(paired());
  else if (command === "remove") {
    console.log(
      `${phones.remove() ? "Removed." : "No phone was connected."} ${CLEAN_UP}`,
    );
  } else return false;
  return true;
}

try {
  if (!(await run(process.argv.slice(2)))) {
    console.error(USAGE);
    process.exitCode = 2;
  }
  // The handler above would keep nothing alive, but a socket to the push
  // service can.
  process.exit();
} catch (error) {
  if (!(error instanceof LataError)) throw error;
  console.error(error.message);
  process.exit(1);
}
