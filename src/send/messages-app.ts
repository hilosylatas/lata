import { spawn } from "node:child_process";

// The only code that controls the Messages app. Everything it is asked to send
// has already passed policy.ts and the outbox.

export type Target =
  { kind: "person"; handle: string } | { kind: "group"; guid: string };

/** Messages turns SMS into RCS by itself when it can. */
export type Service = "iMessage" | "SMS";

export interface SendRequest {
  target: Target;
  /** Ignored for a group, which has its own. */
  service: Service;
  text: string;
}

/**
 * What asking Messages came to. "asked" doesn't mean that anything was sent.
 * After "unclear", the text may or may not have gone out.
 */
export type SendAnswer = "asked" | "not_permitted" | "not_found" | "unclear";

export type SendWithMessages = (request: SendRequest) => Promise<SendAnswer>;

const TIMEOUT_MS = 120_000;
/** Can't be in a text, because checkText refuses control characters. */
const SEPARATOR = 31;
const NOT_PERMITTED = -1743;
const NOT_FOUND = -1728;

// The text arrives through stdin, never as part of the script. Arguments would
// show in the process list.
const SCRIPT = `
use framework "Foundation"
use scripting additions
set theInput to current application's NSFileHandle's fileHandleWithStandardInput()'s readDataToEndOfFile()
set theInput to current application's NSString's alloc()'s initWithData:theInput encoding:(current application's NSUTF8StringEncoding)
set {theKind, theService, theTarget, theText} to (theInput's componentsSeparatedByString:(character id ${SEPARATOR})) as list
tell application "Messages"
  if theKind is "group" then
    set theRecipient to chat id theTarget
  else if theService is "SMS" then
    set theRecipient to participant theTarget of (1st account whose service type = SMS)
  else
    set theRecipient to participant theTarget of (1st account whose service type = iMessage)
  end if
  send theText to theRecipient
end tell`;

export const sendWithMessages: SendWithMessages = ({ target, service, text }) =>
  new Promise((resolve) => {
    const child = spawn("/usr/bin/osascript", ["-e", SCRIPT], {
      stdio: ["pipe", "ignore", "pipe"],
      timeout: TIMEOUT_MS,
    });
    let problem = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      problem = (problem + chunk).slice(-1000);
    });
    child.stdin.on("error", () => {});
    child.once("error", () => resolve("unclear"));
    child.once("close", (code) => {
      if (code === 0) return resolve("asked");
      // The rest can repeat the recipient, so it isn't logged.
      const number = Number(/\((-?\d+)\)\s*$/.exec(problem)?.[1]);
      if (number === NOT_PERMITTED) return resolve("not_permitted");
      resolve(number === NOT_FOUND ? "not_found" : "unclear");
    });
    const id = target.kind === "group" ? target.guid : target.handle;
    child.stdin.end(
      [target.kind, service, id, text].join(String.fromCharCode(SEPARATOR)),
    );
  });
