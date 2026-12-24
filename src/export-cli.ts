// Writes new messages to a synced folder. Meant to be run on a schedule:
//   npm run export
import { loadConfig } from "./config.ts";
import { LataError } from "./errors.ts";
import { runExport } from "./export.ts";

const config = loadConfig();
const log = (text: string) =>
  console.error(`${new Date().toISOString()} lata export: ${text}`);

// Never log message content. That includes the text of unexpected errors.
try {
  const { messages, withheld, skippedOld, deleted, undeleted } =
    runExport(config);
  log(
    `${messages} exported, ${withheld} withheld, ${skippedOld} skipped as old, ${deleted} files deleted`,
  );
  if (undeleted > 0) {
    log(`${undeleted} expired files could not be deleted`);
    process.exitCode = 1;
  }
} catch (error) {
  if (error instanceof LataError) {
    log(error.message);
  } else {
    const { name, code } = error as NodeJS.ErrnoException;
    log(`unexpected error (${name}, ${code ?? "no code"})`);
  }
  process.exitCode = 1;
}
