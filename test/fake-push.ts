import { appendFileSync } from "node:fs";

// Takes Apple's place in a command that a test starts, with `--import`. Writes
// down each notification, so that nothing leaves the Mac.

/** How long each takes. It counts only if the command waits for that. */
const { FAKE_PUSH_FILE, FAKE_PUSH_MS = "0" } = process.env;

globalThis.fetch = async (url, init) => {
  if (!FAKE_PUSH_FILE) throw new Error("Tests must not use the network.");
  const body = Buffer.from(init?.body as Uint8Array).toString("base64url");
  const push = { endpoint: String(url), body };
  await new Promise((resolve) => setTimeout(resolve, Number(FAKE_PUSH_MS)));
  appendFileSync(FAKE_PUSH_FILE, `${JSON.stringify(push)}\n`);
  return new Response(null, { status: 201 });
};
