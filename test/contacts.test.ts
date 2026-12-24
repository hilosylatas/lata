import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AddressBook } from "../src/contacts/address-book.ts";
import { isShortCode, normalizeHandle } from "../src/contacts/normalize.ts";
import { Fixture } from "./fixtures/build-db.ts";

test("normalizes phone numbers, emails and sender names", () => {
  const cases: [string, string, string][] = [
    ["+15550100123", "1", "+15550100123"],
    ["(555) 010-0123", "1", "+15550100123"],
    ["1 555 010 0123", "1", "+15550100123"],
    ["555-010-0123 ext. 9", "1", "+15550100123"],
    ["555-010-0123x9", "1", "+15550100123"],
    ["07700 900123", "44", "+447700900123"],
    ["0044 7700 900123", "44", "+447700900123"],
    ["447700900123", "44", "+447700900123"],
    ["55501", "1", "55501"],
    ["9123 4567", "65", "+6591234567"],
    ["+65 9123 4567", "65", "+6591234567"],
    ["Person@Example.com", "1", "person@example.com"],
    ["AMAZON2", "1", "amazon2"],
  ];
  for (const [raw, country, expected] of cases) {
    assert.equal(normalizeHandle(raw, country), expected, raw);
  }
});

test("recognizes short codes", () => {
  for (const handle of ["55501", "AMAZON2", "123456"]) {
    assert.ok(isShortCode(handle), handle);
  }
  for (const handle of [
    "+15550100123",
    "5550100123",
    "91234567",
    "a@example.com",
  ]) {
    assert.ok(!isShortCode(handle), handle);
  }
});

test("resolves names across accounts", (t) => {
  const fixture = new Fixture();
  t.after(() => fixture.cleanup());
  fixture.contacts("A", [
    { first: "Ana", last: "Example", phones: ["(555) 010-0001"] },
  ]);
  fixture.contacts("B", [
    { organization: "Example Dental", emails: ["Office@Example.com"] },
    { first: "Other", phones: ["+1 555 010 0001"] },
  ]);
  const book = new AddressBook(fixture.addressBookDir, "1");
  assert.equal(book.nameFor("+15550100001"), "Ana Example");
  assert.equal(book.nameFor("office@example.com"), "Example Dental");
  assert.equal(book.nameFor("+15550100009"), null);
});

test("no Contacts data is fine; a folder that can't be read is not", (t) => {
  const missing = new AddressBook("/nonexistent", "1");
  assert.ok(missing.isAvailable());
  assert.equal(missing.nameFor("55501"), null);

  const fixture = new Fixture();
  t.after(() => {
    chmodSync(fixture.addressBookDir, 0o700);
    fixture.cleanup();
  });
  fixture.contacts("A", [{ first: "Ana", phones: ["+15550100001"] }]);
  chmodSync(fixture.addressBookDir, 0o000);
  assert.ok(!new AddressBook(fixture.addressBookDir, "1").isAvailable());
});

test("an account that becomes unreadable keeps its earlier contacts", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const fixture = new Fixture();
  t.after(() => fixture.cleanup());
  fixture.contacts("A", [{ first: "Ana", phones: ["+15550100001"] }]);
  fixture.contacts("B", [{ first: "Ben", phones: ["+15550100002"] }]);
  const book = new AddressBook(fixture.addressBookDir, "1");
  assert.ok(book.isAvailable());

  writeFileSync(
    join(fixture.addressBookDir, "Sources", "B", "AddressBook-v22.abcddb"),
    "not a database",
  );
  t.mock.timers.tick(11 * 60 * 1000);
  assert.equal(book.nameFor("+15550100001"), "Ana");
  assert.equal(book.nameFor("+15550100002"), "Ben");
  assert.ok(book.isAvailable());

  // Without those earlier contacts, Ben would look unknown.
  const restarted = new AddressBook(fixture.addressBookDir, "1");
  assert.ok(!restarted.isAvailable());
  assert.equal(restarted.nameFor("+15550100001"), "Ana");
});
