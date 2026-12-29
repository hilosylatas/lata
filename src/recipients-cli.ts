// Lets the user manage who agents can text without approval. Groups can only be
// allowed on the phone, and are removed by the chat_id that the list shows:
//   npm run recipients -- list
//   npm run recipients -- allow "+1 555 010 0001"
//   npm run recipients -- remove "+1 555 010 0001"
import { loadConfig } from "./config.ts";
import { createContext } from "./context.ts";
import { decodeChatId, encodeChatId } from "./cursor.ts";
import { LataError } from "./errors.ts";
import { Recipients } from "./recipients.ts";
import { SendPolicy } from "./send/policy.ts";
import { formatRecipient } from "./send/recipient.ts";

const config = loadConfig();
const recipients = new Recipients(config);
const [command, recipient, ...rest] = process.argv.slice(2);

/** Who is in it, if Messages can be read. */
function describeGroup(guid: string): string {
  try {
    const context = createContext(config);
    const policy = new SendPolicy(config, context, recipients);
    const group = policy.describe({ kind: "group", guid }, null);
    return formatRecipient(group, context.texts);
  } catch {
    return "A group. Messages can't be read, so it can't say which.";
  }
}

function remove(recipient: string): string {
  const guid = decodeChatId(recipient);
  if (guid === null) return recipients.remove(recipient).recipient;
  recipients.removeGroup(guid);
  return "the group";
}

try {
  if (command === "list" && recipient === undefined) {
    for (const entry of recipients.list()) console.log(entry.recipient);
    for (const { chat } of recipients.groups()) {
      console.log(`${encodeChatId(chat)}  ${describeGroup(chat)}`);
    }
  } else if (command === "allow" && recipient && rest.length === 0) {
    console.log(`Allowed ${recipients.allow(recipient).recipient}`);
  } else if (command === "remove" && recipient && rest.length === 0) {
    console.log(`Removed ${remove(recipient)}`);
  } else {
    console.error(
      'Usage: npm run recipients -- list | allow "<recipient>" | remove "<recipient or chat_id>"',
    );
    process.exitCode = 2;
  }
} catch (error) {
  if (!(error instanceof LataError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
