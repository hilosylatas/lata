// Lets the user approve and manage what agents want to send:
//   npm run outbox -- list
//   npm run outbox -- approve <send_id>   also: show, cancel, pause, resume
//   npm run outbox -- stop                cancels everything not sent yet
import { createInterface } from "node:readline/promises";
import { loadConfig } from "./config.ts";
import { createContext } from "./context.ts";
import { LataError } from "./errors.ts";
import { alsoAllowsNote } from "./send/approval.ts";
import { createSends } from "./send/create.ts";
import { formatPreview } from "./send/service.ts";

const USAGE =
  "Usage: npm run outbox -- list | stop | show <send_id> | approve <send_id> | cancel <send_id> | pause <send_id> | resume <send_id>";

const config = loadConfig();
const { service } = createSends(config, createContext(config));

function show(id: string): void {
  const preview = service.preview(id);
  const { length } = preview.texts;
  console.log(
    `${formatPreview(preview)}\n\n${length} text${length === 1 ? "" : "s"}`,
  );
  const { also_allows } = preview;
  if (also_allows !== null) console.log(alsoAllowsNote(also_allows));
}

async function approve(id: string): Promise<void> {
  if (service.status(id).state !== "waiting_for_approval") {
    throw new LataError("Nothing with that send_id is waiting for approval.");
  }
  // A program could answer for the user. This only makes it less easy.
  if (!process.stdin.isTTY) {
    throw new LataError("Run this yourself, in a terminal.");
  }
  show(id);
  const input = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  const answer = await input.question("Type yes to send: ");
  input.close();
  if (answer.trim().toLowerCase() !== "yes") {
    console.log("Not approved. It is still waiting.");
    return;
  }
  service.approve(id);
  console.log("Approved. It goes out while lata is running with sending on.");
}

async function run([command, id, ...rest]: string[]): Promise<boolean> {
  if (rest.length > 0) return false;
  if (id === undefined) {
    if (command === "list") {
      for (const { send_id, state, reason, counts } of service.open()) {
        const why = reason ? ` (${reason})` : "";
        console.log(`${send_id}  ${state}${why}  ${JSON.stringify(counts)}`);
      }
      return true;
    }
    if (command === "stop") {
      console.log(`Cancelled ${service.stop()}.`);
      return true;
    }
    return false;
  }
  if (command === "show") show(id);
  else if (command === "approve") await approve(id);
  else if (command === "cancel") {
    console.log(`Cancelled ${service.cancel(id)}.`);
  } else if (command === "pause") service.pause(id);
  else if (command === "resume") service.resume(id);
  else return false;
  return true;
}

try {
  if (!(await run(process.argv.slice(2)))) {
    console.error(USAGE);
    process.exitCode = 2;
  }
} catch (error) {
  if (!(error instanceof LataError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
