import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decodeHistoryCursor,
  encodeChatId,
  encodeHistoryCursor,
} from "../src/cursor.ts";
import type { Chat } from "../src/db/queries.ts";
import { ChatFilter } from "../src/filters.ts";
import { type FilterConditions, matches } from "../src/saved-filters.ts";

const chat = (identifier: string, isGroup = false): Chat => ({
  rowId: 1,
  guid: `any;${isGroup ? "+" : "-"};${identifier}`,
  identifier,
  displayName: null,
  isGroup,
});

test("applies allow and deny lists to chats, with deny winning", () => {
  const ana = chat("+15550100001");
  const ben = chat("+15550100002");
  const group = chat("chat123", true);
  const filter = (allowChats: string[], denyChats: string[]) =>
    new ChatFilter({ allowChats, denyChats, defaultCountryCode: "1" });

  assert.ok(filter([], []).allows(ana));
  assert.ok(!filter([], ["555-010-0001"]).allows(ana));
  assert.ok(filter([], ["555-010-0001"]).allows(group));
  assert.ok(!filter(["555-010-0001"], []).allows(ben));
  assert.ok(!filter([], [encodeChatId(group.guid)]).allows(group));
  assert.ok(!filter(["555-010-0001"], ["+15550100001"]).allows(ana));
  for (const label of ["mobile", "моб", "（自宅）"]) {
    assert.ok(!filter([], [`+1 555 010 0001 ${label}`]).allows(ana), label);
    assert.ok(filter([], [`+1 555 010 0001 ${label}`]).allows(ben), label);
  }
  const bank = chat("Банк 900");
  assert.ok(!filter([], ["банк 900"]).allows(bank));
  assert.ok(filter([], ["900"]).allows(bank));
});

test("saved filters match only when every condition is met", () => {
  const target = {
    sender: "55501",
    chatId: "chat-a",
    text: "Tu CÓDIGO es 123-456",
  };
  const yes: FilterConditions[] = [
    { sender: "55501" },
    { sender_type: "short_code" },
    { chat_id: "chat-a" },
    { text_contains: ["verification", "código"] },
    { number_length: { min: 6, max: 6 } },
    {
      sender_type: "short_code",
      text_contains: ["código"],
      number_length: { min: 4, max: 8 },
    },
  ];
  const no: FilterConditions[] = [
    { sender: "55502" },
    { chat_id: "chat-b" },
    { text_contains: ["c.digo"] },
    { number_length: { min: 3, max: 5 } },
    { sender_type: "short_code", text_contains: ["verification"] },
  ];
  for (const filter of yes) {
    assert.ok(matches(filter, target, "1"), JSON.stringify(filter));
  }
  for (const filter of no) {
    assert.ok(!matches(filter, target, "1"), JSON.stringify(filter));
  }
});

test("saved filters handle other scripts and phone formats", () => {
  const target = { sender: "+15550100001", chatId: "a", text: "رمز ١٢٣٤٥٦" };
  const number_length = { min: 6, max: 6 };
  assert.ok(matches({ number_length }, target, "1"));
  assert.ok(matches({ sender: "(555) 010-0001" }, target, "1"));
  assert.ok(!matches({ sender_type: "short_code" }, target, "1"));
});

test("sender conditions never match the user's own messages", () => {
  const target = { sender: null, chatId: "a", text: "hi" };
  assert.ok(!matches({ sender: "55501" }, target, "1"));
  assert.ok(!matches({ sender_type: "short_code" }, target, "1"));
  assert.ok(matches({ chat_id: "a" }, target, "1"));
});

test("conversation cursors work past 2032", () => {
  const position = { date: 1_100_000_000_000_000_000n, rowId: 42 };
  assert.deepEqual(
    decodeHistoryCursor(encodeHistoryCursor(position)),
    position,
  );
});
