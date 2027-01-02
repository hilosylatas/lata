// Turns remote access on for a hostname:
//   node src/resume-remote.ts --certificates-checked mac.example.com
// hilo's npm run access -- resume runs this, once it has
// checked for certificates that could let someone intercept that access. The
// argument only prevents mistakes: any program on the Mac could pass it. See "Pausing
// remote access" in docs/design.md for what hilo relies on.
import { RemoteAccess } from "./access.ts";
import { loadConfig, parseHost } from "./config.ts";
import { LataError } from "./errors.ts";

/** Null unless hilo passed exactly what this version knows. */
function readHost([argument, host = "", ...rest]: string[]): string | null {
  const isKnown = argument === "--certificates-checked" && rest.length === 0;
  // A newer hilo could pass another option there.
  if (!isKnown || host.startsWith("-")) return null;
  try {
    return parseHost(host);
  } catch {
    return null;
  }
}

const host = readHost(process.argv.slice(2));
if (host === null) {
  console.error(
    "Don't run this yourself. Run npm run access -- resume in the hilo folder, which first checks that turning access on is safe.",
  );
  process.exit(2);
}
try {
  const { accessPath } = loadConfig();
  new RemoteAccess(accessPath, host).resume(host);
  console.log(accessPath);
} catch (error) {
  if (!(error instanceof LataError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
