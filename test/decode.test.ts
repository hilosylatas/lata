import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeAttributedBody } from "../src/decode/attributed-body.ts";
import { appleTimeToIso, msToAppleTime } from "../src/decode/timestamp.ts";
import bodies from "./fixtures/attributed-bodies.json" with { type: "json" };

const blob = (base64: string) => Buffer.from(base64, "base64");

const EXPECTED: Record<string, string> = {
  ascii: "Lunch at noon?",
  emoji: "Café 🌮 👍🏽",
  attachment: "\uFFFCLook at this",
  len127: "a".repeat(127),
  len128: "b".repeat(128),
};

test("decodes every NSArchiver fixture", () => {
  for (const [name, base64] of Object.entries(bodies)) {
    const expected = EXPECTED[name.replace("_mutable", "")];
    assert.ok(expected, name);
    assert.equal(decodeAttributedBody(blob(base64)), expected, name);
  }
});

/** Replaces the text of a real blob, with a chosen length encoding. */
function withText(prefix: number[], text: string): Buffer {
  const original = blob(bodies.ascii);
  const start = original.indexOf("Lunch");
  return Buffer.concat([
    original.subarray(0, start - 1),
    Buffer.from(prefix),
    Buffer.from(text),
    original.subarray(start + 14),
  ]);
}

test("decodes 16-bit and 32-bit lengths", () => {
  const cases: [number[], number][] = [
    [[0x81, 0xff, 0x7f], 32_767],
    [[0x81, 0xff, 0xff], 65_535],
    [[0x82, 0xff, 0xff, 0, 0], 65_535],
    [[0x82, 0, 0, 1, 0], 65_536],
  ];
  for (const [prefix, length] of cases) {
    const text = "x".repeat(length);
    assert.equal(decodeAttributedBody(withText(prefix, text)), text);
  }
});

test("returns null for malformed blobs", () => {
  assert.equal(decodeAttributedBody(Buffer.alloc(0)), null);
  assert.equal(decodeAttributedBody(Buffer.from("NSString")), null);
  assert.equal(decodeAttributedBody(withText([0x83], "x")), null);
  assert.equal(
    decodeAttributedBody(withText([0x82, 255, 255, 255, 255], "x")),
    null,
  );
});

test("never throws, or returns partial text, on truncated blobs", () => {
  for (const name of ["emoji", "len128"] as const) {
    const full = blob(bodies[name]);
    for (let end = 0; end < full.length; end++) {
      const text = decodeAttributedBody(full.subarray(0, end));
      assert.ok(text === null || text === EXPECTED[name], `${name} at ${end}`);
    }
  }
});

test("converts Apple timestamps", () => {
  assert.equal(appleTimeToIso(0n), null);
  assert.equal(appleTimeToIso(1_000_000_000n), "2001-01-01T00:00:01.000Z");
  assert.equal(
    appleTimeToIso(788_918_400_123_456_789n),
    "2026-01-01T00:00:00.123Z",
  );
  const now = Date.now();
  assert.equal(appleTimeToIso(msToAppleTime(now)), new Date(now).toISOString());
});
