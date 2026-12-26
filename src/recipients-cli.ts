// Lets the user manage the people whom agents can text without approval:
//   npm run recipients -- list
//   npm run recipients -- allow "+1 555 010 0001"
//   npm run recipients -- remove "+1 555 010 0001"
import { loadConfig } from "./config.ts";
import { LataError } from "./errors.ts";
import { Recipients } from "./recipients.ts";

const recipients = new Recipients(loadConfig());
const [command, recipient, ...rest] = process.argv.slice(2);

try {
  if (command === "list" && recipient === undefined) {
    for (const entry of recipients.list()) console.log(entry.recipient);
  } else if (command === "allow" && recipient && rest.length === 0) {
    console.log(`Allowed ${recipients.allow(recipient).recipient}`);
  } else if (command === "remove" && recipient && rest.length === 0) {
    console.log(`Removed ${recipients.remove(recipient).recipient}`);
  } else {
    console.error(
      'Usage: npm run recipients -- list | allow "<recipient>" | remove "<recipient>"',
    );
    process.exitCode = 2;
  }
} catch (error) {
  if (!(error instanceof LataError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
