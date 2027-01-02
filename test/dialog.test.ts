import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { spawnTied } from "../src/dialog.ts";

// None of these show anything.

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("passes on what the program says, and how it ended", async () => {
  for (const code of [0, 3]) {
    const script = `printf '%s' "$1"; exit ${code}`;
    const text = `it's "$HOME"; exit 1`;
    const child = spawnTied("/bin/sh", ["-c", script, "sh", text]);
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    const [closed] = await once(child, "close");
    assert.deepEqual([closed, output], [code, text]);
  }
});

test("a dialog closes even if lata is killed", async (t) => {
  const dialog = new URL("../src/dialog.ts", import.meta.url);
  // osascript, as for a dialog, but it only waits.
  const script = `
    import { spawnTied } from ${JSON.stringify(dialog.href)};
    const script = 'echo $$; exec /usr/bin/osascript -e "delay 30"';
    spawnTied("/bin/sh", ["-c", script]).stdout.pipe(process.stdout);`;
  const lata = spawn(
    process.execPath,
    ["--input-type=module-typescript", "-e", script],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  t.after(() => lata.kill("SIGKILL"));
  const [line] = await once(lata.stdout, "data");
  const pid = Number(line);
  await sleep(300);
  assert.ok(isRunning(pid));
  lata.kill("SIGKILL");
  for (let i = 0; i < 100 && isRunning(pid); i++) await sleep(50);
  assert.ok(!isRunning(pid));
});

test("a dialog that can't start counts as not shown", () => {
  const dialog = new URL("../src/dialog.ts", import.meta.url);
  // Uses up every file first, and only goes on if that worked, so that this
  // never shows one.
  const script = `
    import { openSync, writeSync } from "node:fs";
    import { showDialog } from ${JSON.stringify(dialog.href)};
    let code = "";
    while (!code) {
      try { openSync("/dev/null"); } catch (error) { code = error.code; }
    }
    if (code !== "EMFILE") process.exit(9);
    const { opened, answer } = showDialog({ title: "", message: "", buttons: ["OK"] });
    writeSync(1, JSON.stringify([await opened, await answer]));`;
  const { status, stdout, stderr } = spawnSync(
    "/bin/sh",
    [
      "-c",
      'ulimit -n 100 && exec "$@"',
      "sh",
      process.execPath,
      "--input-type=module-typescript",
      "-e",
      script,
    ],
    { encoding: "utf8" },
  );
  assert.equal(status, 0, stderr);
  assert.equal(stdout.trim(), "[false,null]");
});
