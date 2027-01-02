// Shows or pauses the access of agents that connect through hilo:
//   npm run remote -- status
//   npm run remote -- pause
import { HOW_TO_RESUME, RemoteAccess } from "./access.ts";
import { loadConfig } from "./config.ts";
import { LataError } from "./errors.ts";
import { Outbox } from "./send/outbox.ts";

const USAGE = "Usage: npm run remote -- status | pause";

const config = loadConfig();
const access = new RemoteAccess(config.accessPath, null);
/** The lata that hilo runs could have other settings. */
const FILE = `File: ${config.accessPath}`;

function status(): string {
  const { onFor, isReadable } = access.state();
  if (onFor !== null) {
    return `Remote access is on. Agents that connect to ${onFor} can use lata.`;
  }
  const why = isReadable
    ? ""
    : ", because lata can't read the file that says whether it is on";
  return `Remote access is off${why}. ${HOW_TO_RESUME}`;
}

function pause(): void {
  const outbox = new Outbox(config.outboxPath);
  const cancelled = access.pause(() => outbox.cancelRemote());
  console.log(`Paused. ${HOW_TO_RESUME}\n${FILE}`);
  if (cancelled === null) {
    throw new LataError(
      "But lata couldn't cancel what agents already asked to send, so it may still go out. Run npm run outbox -- stop.",
    );
  }
  console.log(`Texts cancelled: ${cancelled}\nOutbox: ${config.outboxPath}`);
}

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === "status" && rest.length === 0) {
    console.log(`${status()}\n${FILE}`);
  } else if (command === "pause" && rest.length === 0) pause();
  else {
    console.error(USAGE);
    process.exitCode = 2;
  }
} catch (error) {
  if (!(error instanceof LataError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
