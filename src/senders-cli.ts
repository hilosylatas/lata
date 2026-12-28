// Lets the user manage allowed senders on the Mac, without an MCP client:
//   npm run senders -- list
//   npm run senders -- allow "+1 555 010 0001"
//   npm run senders -- remove "+1 555 010 0001"
import { existsSync } from "node:fs";
import { loadConfig } from "./config.ts";
import { AddressBook } from "./contacts/address-book.ts";
import { LataError } from "./errors.ts";
import { Outbox } from "./send/outbox.ts";
import { Senders } from "./senders.ts";

const config = loadConfig();
const contacts = new AddressBook(
  config.addressBookDir,
  config.defaultCountryCode,
);
const senders = new Senders(config, contacts);

function allow(raw: string): string {
  const { sender } = senders.allow(raw);
  // The phone may still be asking about them. If this fails, answering there
  // does no harm.
  if (existsSync(config.outboxPath)) {
    try {
      new Outbox(config.outboxPath).settleSender(sender);
    } catch {}
  }
  return sender;
}

const [command, sender, ...rest] = process.argv.slice(2);

try {
  if (command === "list" && sender === undefined) {
    for (const entry of senders.list()) console.log(entry.sender);
  } else if (command === "allow" && sender && rest.length === 0) {
    console.log(`Allowed ${allow(sender)}`);
  } else if (command === "remove" && sender && rest.length === 0) {
    console.log(`Removed ${senders.remove(sender).sender}`);
  } else {
    console.error(
      'Usage: npm run senders -- list | allow "<sender>" | remove "<sender>"',
    );
    process.exitCode = 2;
  }
} catch (error) {
  if (!(error instanceof LataError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
