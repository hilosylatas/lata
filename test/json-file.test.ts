import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SavedFilters } from "../src/saved-filters.ts";

const ADDS = 25;

/** Adds filters from a separate process, as a second lata server would. */
function addFrom(path: string, prefix: string): Promise<number | null> {
  const script = `
    const { SavedFilters } = await import(${JSON.stringify(
      new URL("../src/saved-filters.ts", import.meta.url).href,
    )});
    const filters = new SavedFilters(${JSON.stringify(path)});
    for (let i = 0; i < ${ADDS}; i++) filters.add({ sender: "${prefix}" + i });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: "inherit",
  });
  return new Promise((resolve) => child.on("exit", resolve));
}

test("changes from processes running at once are all kept", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lata-test-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, "filters.json");
  const codes = await Promise.all(["a", "b", "c"].map((p) => addFrom(path, p)));
  assert.deepEqual(codes, [0, 0, 0]);
  assert.equal(new SavedFilters(path).list().length, 3 * ADDS);
});
