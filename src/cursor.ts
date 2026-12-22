import { LataError } from "./errors.ts";

// Clients treat cursors and chat ids as opaque strings. The prefix stops one
// kind from being accepted where another is expected.

const encode = (value: string) => Buffer.from(value).toString("base64url");
const decode = (value: string) => Buffer.from(value, "base64url").toString();

/** Position in arrival order, used by list_messages_since. */
export function encodeCursor(rowId: number): string {
  return encode(`m:${rowId}`);
}

export function decodeCursor(cursor: string): number {
  const match = /^m:(\d{1,15})$/.exec(decode(cursor));
  if (!match) {
    throw new LataError(
      "Invalid cursor. Pass next_cursor from an earlier list_messages_since result, or omit it to start from now.",
    );
  }
  return Number(match[1]);
}

/** Position in one conversation's date order, used by get_conversation. */
export interface HistoryPosition {
  date: bigint;
  rowId: number;
}

export function encodeHistoryCursor({ date, rowId }: HistoryPosition): string {
  return encode(`h:${date}:${rowId}`);
}

export function decodeHistoryCursor(cursor: string): HistoryPosition {
  const match = /^h:(-?\d{1,20}):(\d{1,15})$/.exec(decode(cursor));
  if (!match?.[1] || !match[2]) {
    throw new LataError(
      "Invalid before value. Pass previous_cursor from an earlier get_conversation result.",
    );
  }
  return { date: BigInt(match[1]), rowId: Number(match[2]) };
}

export function encodeChatId(guid: string): string {
  return encode(`c:${guid}`);
}

/** Returns null when the value is not a chat id. */
export function decodeChatId(chatId: string): string | null {
  const value = decode(chatId);
  return value.startsWith("c:") ? value.slice(2) : null;
}
