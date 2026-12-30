import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { AddressBook } from "../src/contacts/address-book.ts";
import {
  isShortCode,
  normalizeEntry,
  normalizeHandle,
} from "../src/contacts/normalize.ts";
import { readAccount } from "../src/phone/account.ts";
import { Fixture } from "./fixtures/build-db.ts";

test("normalizes phone numbers, emails and sender names", () => {
  const cases: [string, string, string][] = [
    ["+15550100123", "1", "+15550100123"],
    ["(555) 010-0123", "1", "+15550100123"],
    ["1 555 010 0123", "1", "+15550100123"],
    ["555-010-0123 ext. 9", "1", "+15550100123"],
    ["555-010-0123x9", "1", "+15550100123"],
    ["090-1234-5678", "81", "+819012345678"],
    ["090ー1234ー5678", "81", "+819012345678"],
    ["銀行ー900", "81", "銀行ー900"],
    ["07700 900123", "44", "+447700900123"],
    ["0044 7700 900123", "44", "+447700900123"],
    ["447700900123", "44", "+447700900123"],
    ["8 999 123-45-67", "7", "+79991234567"],
    ["999 123-45-67", "7", "+79991234567"],
    ["7 999 123-45-67", "7", "+79991234567"],
    ["06 30 123 4567", "36", "+36301234567"],
    ["30 123 4567", "36", "+36301234567"],
    ["06 1234 5678", "39", "+390612345678"],
    ["+39 06 1234 5678", "39", "+390612345678"],
    ["030 1234567", "49", "+49301234567"],
    // In Brazil, 55 is both the country code and an area code.
    ["55 99123 4567", "55", "+5555991234567"],
    ["55 11 99123 4567", "55", "+5511991234567"],
    // Valid with the country code already there, and without it.
    ["4915112345678", "49", "+4915112345678"],
    ["62812345678", "62", "+62812345678"],
    ["38343201234", "383", "+38343201234"],
    // A country that doesn't use a leading 0.
    ["0 512 345 678", "48", "+48512345678"],
    ["512 345 678", "48", "+48512345678"],
    ["061 08 01 33", "241", "+24161080133"],
    // With extra digits in front, it isn't taken for the number after them.
    ["1112015550123", "1", "+1112015550123"],
    ["01112015550123", "1", "+11112015550123"],
    ["08 999 123-45-67", "7", "+789991234567"],
    ["1252013800138000", "86", "+861252013800138000"],
    ["0 15 11 99123 4567", "55", "+551511991234567"],
    ["138 0013 8000", "86", "+8613800138000"],
    ["011 99123 4567", "55", "+5511991234567"],
    // Not valid to the library, such as a new range or an unknown country code.
    ["0 555 010 0123", "1", "+15550100123"],
    ["0911234567890", "91", "+91911234567890"],
    ["01234 5678", "999", "+99912345678"],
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

test("finds a whole number in what the user typed, and keeps the text", () => {
  const cases: [string, string, string[]][] = [
    ["+7 999 123-45-67 моб", "7", ["+79991234567"]],
    ["моб +7 999 123-45-67", "7", ["+79991234567"]],
    ["090-1234-5678（自宅）", "81", ["+819012345678"]],
    ["090ー1234ー5678 自宅", "81", ["+819012345678"]],
    ["+1 555 010 0123 mobile", "1", ["+15550100123"]],
    ["携帯090-1234-5678", "81", ["+819012345678"]],
    ["моб+7 999 123-45-67", "7", ["+79991234567"]],
    ["моб 999/123/45/67", "7", ["+79991234567"]],
    ["моб 1 555 010 0123", "1", ["+15550100123"]],
    // This could be a 2 that belongs to the label, or to the number.
    ["Home2 (555) 010-0123", "1", []],
    ["Büro 2 030 123456", "49", []],
    ["work2: 090-1234-5678", "81", []],
    ["work2+81 90-1234-5678", "81", []],
    ["Büro 12 030 1234567", "49", []],
    ["Office 2) 030 1234567", "49", []],
    ["Home 030 1234567 (2)", "49", ["+49301234567"]],
    // Many countries write numbers without a leading 0.
    ["138 0013 8000 手机", "86", ["+8613800138000"]],
    ["手机 138 0013 8000", "86", ["+8613800138000"]],
    ["κινητό 694 123 4567", "30", ["+306941234567"]],
    ["999 123-45-67 моб", "7", ["+79991234567"]],
    ["8 999 123-45-67 моб", "7", ["+79991234567"]],
    // A number in the label isn't part of the phone number.
    ["+44 20 7946 0000 office 2", "44", ["+442079460000"]],
    ["HSBC 08001234567", "44", ["+448001234567"]],
    // Not a whole phone number, so this is only a name.
    ["Банк 900", "7", []],
    ["AMAZON2", "1", []],
    ["mobile", "1", []],
  ];
  for (const [raw, country, numbers] of cases) {
    const expected = [raw.toLowerCase(), ...numbers];
    assert.deepEqual(normalizeEntry(raw, country), expected, raw);
    // A sender who chose this as their name is never taken for the number.
    assert.equal(normalizeHandle(raw, country), raw.toLowerCase(), raw);
  }
  for (const plain of ["(555) 010-0123", "55501", "Ana@Example.com"]) {
    assert.deepEqual(normalizeEntry(plain, "1"), [normalizeHandle(plain, "1")]);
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

test("a labelled number in Contacts matches, and so does a sender name", (t) => {
  const fixture = new Fixture();
  t.after(() => fixture.cleanup());
  fixture.contacts("A", [
    { first: "Ana", phones: ["+1 555 010 0001 моб"] },
    { organization: "Bank", phones: ["Банк 900"] },
    { organization: "Shop", phones: ["Shop 555 010 0003"] },
  ]);
  const book = new AddressBook(fixture.addressBookDir, "1");
  assert.equal(book.nameFor("+15550100001"), "Ana");
  assert.equal(book.nameFor("БАНК 900"), "Bank");
  assert.ok(!book.has("900"));
  assert.equal(book.nameFor("SHOP 555 010 0003"), "Shop");
  // A stranger can't pass for Ana by having her number in their name.
  assert.ok(!book.has("Ana +1 555 010 0001"));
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

test("knows whose account it is from their own card", (t) => {
  const fixture = new Fixture();
  t.after(() => fixture.cleanup());
  const read = () => readAccount(new AddressBook(fixture.addressBookDir, "1"));
  assert.equal(read(), "missing");
  // Contacts can mark an empty card too.
  fixture.contacts("a", [{ isUser: true }]);
  assert.equal(read(), "missing");
  fixture.contacts("b", [
    { first: "Ana", last: "Example", phones: ["555-010-0001"] },
    {
      first: "Sam",
      last: "Example",
      phones: ["(555) 010-0009", "+1 555 010 0009", " "],
      emails: ["Sam@Example.com"],
      isUser: true,
    },
  ]);
  const sam = {
    name: "Sam Example",
    addresses: ["(555) 010-0009", "Sam@Example.com"],
  };
  assert.deepEqual(read(), sam);
  // What is left may be less than the phone already has.
  const damaged = join(
    fixture.addressBookDir,
    "Sources/a/AddressBook-v22.abcddb",
  );
  writeFileSync(damaged, "not a database ".repeat(100));
  assert.equal(read(), "unreadable");
});

test("the user's name wins over a company or nickname on another card", (t) => {
  const fixture = new Fixture();
  t.after(() => fixture.cleanup());
  const name = () => {
    const account = readAccount(new AddressBook(fixture.addressBookDir, "1"));
    return typeof account === "string" ? account : account.name;
  };
  fixture.contacts("a", [{ organization: "Acme", isUser: true }]);
  assert.equal(name(), "Acme");
  fixture.contacts("b", [{ first: "Sam", last: "Example", isUser: true }]);
  assert.equal(name(), "Sam Example");
});

test("a card without a name, or with too much, still fits", (t) => {
  const fixture = new Fixture();
  t.after(() => fixture.cleanup());
  const read = () => readAccount(new AddressBook(fixture.addressBookDir, "1"));
  fixture.contacts("a", [{ emails: ["sam@example.com"], isUser: true }]);
  assert.deepEqual(read(), { name: null, addresses: ["sam@example.com"] });
  const emails = Array.from(
    { length: 40 },
    (_, index) => `${index}${"a".repeat(60)}@${"b".repeat(175)}.example.com`,
  );
  const phones = ["名".repeat(200)];
  fixture.contacts("b", [
    { first: "名".repeat(5000), phones, emails, isUser: true },
  ]);
  const account = read();
  assert.ok(typeof account !== "string" && account.addresses.length === 10);
  // What is left of 4 KB after encryption, and the rest of the message.
  assert.ok(Buffer.byteLength(JSON.stringify(read())) < 3400);
});

test("shows the user's number as it is on the card, whatever the country", (t) => {
  const fixture = new Fixture();
  t.after(() => fixture.cleanup());
  const phones = ["07700 900123"];
  fixture.contacts("a", [{ first: "Sam", phones, isUser: true }]);
  // The terminal often doesn't have the country code of the MCP client.
  for (const code of ["1", "44"]) {
    const contacts = new AddressBook(fixture.addressBookDir, code);
    assert.deepEqual(readAccount(contacts), { name: "Sam", addresses: phones });
  }
});

test("names still work if macOS stops marking the user's card", (t) => {
  const fixture = new Fixture();
  t.after(() => fixture.cleanup());
  fixture.contacts("a", [
    { first: "Ana", phones: ["+15550100001"], isUser: true },
  ]);
  const path = join(fixture.addressBookDir, "Sources/a/AddressBook-v22.abcddb");
  const db = new DatabaseSync(path);
  db.exec("ALTER TABLE ZABCDRECORD DROP COLUMN ZCONTAINERWHERECONTACTISME");
  db.close();
  const contacts = new AddressBook(fixture.addressBookDir, "1");
  assert.equal(readAccount(contacts), "unreadable");
  assert.equal(contacts.nameFor("+15550100001"), "Ana");
});
