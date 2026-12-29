// Lets the user choose the phone that approves sends:
//   npm run phone -- pair mac.example.com
//   npm run phone -- status
//   npm run phone -- test
//   npm run phone -- remove
import { loadConfig, parseHost } from "./config.ts";
import { LataError } from "./errors.ts";
import { textsFor } from "./i18n.ts";
import { newPairing, pairingLink } from "./phone/pairing.ts";
import { sendPush } from "./phone/push.ts";
import { drawQr, qrSquares } from "./phone/qr.ts";
import { type Phone, PhoneStore } from "./phone/store.ts";

const USAGE =
  "Usage: npm run phone -- pair <hostname of your hilo> | status | test | remove";
const CHECK_MS = 500;

const config = loadConfig();
const phones = new PhoneStore(config.phonePath);

const RESULTS = {
  sent: "Sent a test notification. If it doesn't show up, check the app's settings on the phone, under Notifications.",
  failed: "The push service refused the test notification.",
  gone: "This phone doesn't get notifications any more. Pair it again.",
  unconfirmed:
    "Couldn't reach the push service, or it didn't answer. Check the Mac's connection.",
};

async function sendTest(phone: Phone): Promise<void> {
  const { host } = phone;
  const { language } = textsFor(config);
  const result = await sendPush(phone, { test: true, host, language });
  if (result === "gone") phones.markGone(phone.id);
  console.log(RESULTS[result]);
  if (result !== "sent") process.exitCode = 1;
}

async function pair(host: string): Promise<void> {
  // A program could show the code to itself. This only makes it less easy.
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new LataError("Run this yourself, in a terminal.");
  }
  const pending = newPairing(
    { page: config.approvalPage, host: parseHost(host) },
    Date.now(),
    phones.paired(),
  );
  const link = pairingLink(pending);
  const squares = qrSquares(link);
  phones.expect(pending);
  process.once("SIGINT", () => {
    // First, so that no phone can be paired after the check.
    phones.giveUp(pending.id);
    const isPaired = phones.paired()?.id === pending.id;
    console.log(
      isPaired
        ? "\nStopped, but a phone was already paired, and can approve sends and allow senders. If it isn't yours, run this now: npm run phone -- remove"
        : "\nStopped. Nothing changed.",
    );
    process.exit(1);
  });
  console.log(
    squares
      ? `${drawQr(squares)}\n\nScan this with your iPhone's camera, and follow the steps there.`
      : `Open this on your iPhone, and follow the steps there:\n\n${link}`,
  );
  console.log(
    "Don't share it: whoever uses it first can approve sends and allow senders. It works once, for 15 minutes. hilo must be running.\n\nWaiting for the phone. Press Ctrl-C to stop.",
  );
  while (phones.pending()?.id === pending.id) {
    await new Promise((resolve) => setTimeout(resolve, CHECK_MS));
  }
  const phone = phones.paired();
  if (phone?.id !== pending.id) {
    phones.giveUp(pending.id);
    throw new LataError("No phone was paired in time. Nothing changed.");
  }
  console.log("Paired. lata now asks you on this phone.");
  await sendTest(phone);
}

function paired(): Phone {
  const phone = phones.paired();
  if (!phone) throw new LataError("No phone is paired.");
  return phone;
}

async function run([command, host, ...rest]: string[]): Promise<boolean> {
  if (rest.length > 0) return false;
  if (command === "pair" && host) await pair(host);
  else if (host !== undefined) return false;
  else if (command === "status") {
    const { host, page, paired_at } = paired();
    const date = new Date(paired_at).toLocaleString();
    console.log(`Paired ${date}, through ${host}, with the app from ${page}`);
  } else if (command === "test") await sendTest(paired());
  else if (command === "remove") {
    console.log(phones.remove() ? "Removed." : "No phone was paired.");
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
