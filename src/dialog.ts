import { spawn } from "node:child_process";

export interface Dialog {
  title: string;
  message: string;
  /** The last one is what Return chooses. */
  buttons: string[];
}

export interface OpenDialog {
  /** False if it couldn't be shown. */
  opened: Promise<boolean>;
  /** The button that the user chose. Null if none. */
  answer: Promise<string | null>;
}

/** Never throws, and neither promise rejects. */
export type ShowDialog = (dialog: Dialog) => OpenDialog;

/** The user may be asleep, or away from the Mac. */
const CLOSES_AFTER_SECONDS = 12 * 60 * 60;
/** If it can't be shown, osascript fails long before this. */
const OPENING_MS = 3000;

// What it shows arrives as arguments, never as part of the script.
const SCRIPT = `
on run argv
  set theButtons to items 4 thru -1 of argv
  set theAnswer to display dialog (item 2 of argv) with title (item 1 of argv) buttons theButtons default button (count of theButtons) with icon caution giving up after ((item 3 of argv) as integer)
  if gave up of theAnswer then return ""
  return button returned of theAnswer
end run`;

// Runs a program, and ends it once stdin closes. That happens however lata ends,
// even if it is killed. Nothing would listen to the dialog's buttons after that.
const WHILE_OPEN = `
exec 3<&0
"$@" </dev/null 3<&- &
program=$!
{ read -r _ <&3; kill "$program"; } >/dev/null 2>&1 &
watch=$!
exec 3<&-
wait "$program"
code=$?
kill "$watch" 2>/dev/null
exit "$code"`;

/** Starts a program that ends when this process does. */
export const spawnTied = (program: string, args: string[]) =>
  spawn("/bin/sh", ["-c", WHILE_OPEN, "sh", program, ...args], {
    stdio: ["pipe", "pipe", "ignore"],
  });

/** Null if it can't start, such as when too many files are open. */
function start(args: string[]): ReturnType<typeof spawnTied> | null {
  try {
    const child = spawnTied("/usr/bin/osascript", args);
    child.on("error", () => {});
    // Missing then, whatever its type says.
    return child.stdout ? child : null;
  } catch {
    return null;
  }
}

/** Shows a dialog on the Mac. It doesn't control any app. */
export const showDialog: ShowDialog = ({ title, message, buttons }) => {
  const child = start([
    "-e",
    SCRIPT,
    title,
    message,
    String(CLOSES_AFTER_SECONDS),
    ...buttons,
  ]);
  if (!child) {
    return { opened: Promise.resolve(false), answer: Promise.resolve(null) };
  }
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
  });
  const closed = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  const waited = new Promise<true>((resolve) => {
    setTimeout(() => resolve(true), OPENING_MS).unref();
  });
  return {
    opened: Promise.race([closed.then((code) => code === 0), waited]),
    answer: closed.then(
      () => buttons.find((button) => button === output.trim()) ?? null,
    ),
  };
};
