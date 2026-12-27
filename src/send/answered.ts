import type { DatabaseSync } from "node:sqlite";
import { normalizeHandle } from "../contacts/normalize.ts";
import {
  allDirectChats,
  type Chat,
  chatByGuid,
  type MessageRow,
  messagesInChat,
  messagesInChatAfter,
} from "../db/queries.ts";
import { isNoise } from "../filters.ts";
import { MAX_SCAN } from "../tools/messages.ts";
import type { Target } from "./messages-app.ts";
import { outcomeOf } from "./verify.ts";

/**
 * Someone can have one chat for iMessage and another for SMS, and Messages can
 * store their number without the country code. `handles` are all of theirs.
 */
export function chatsOf(
  db: DatabaseSync,
  target: Target,
  countryCode: string,
  handles: string[] = [],
): Chat[] {
  if (target.kind === "person") {
    const theirs = new Set([target.handle, ...handles]);
    return allDirectChats(db).filter(({ identifier }) =>
      theirs.has(normalizeHandle(identifier, countryCode)),
    );
  }
  const chat = chatByGuid(db, target.guid);
  return chat ? [chat] : [];
}

/**
 * Whether the user, or an agent, wrote this, and it may have gone out. One
 * that waits for Send Later hasn't, but it stays marked as scheduled after that.
 */
const isAnswer = (row: MessageRow) =>
  row.isFromMe &&
  !(row.isScheduled && !row.isSent) &&
  !isNoise(row) &&
  outcomeOf(row) !== "failed";

/** What counts as an answer. */
export interface AnswerableSince {
  /** Nanoseconds since 2001-01-01 UTC. */
  date: bigint;
  /** The message to answer. Null if the user approved the reply since. */
  rowId: number | null;
  /** Other numbers and emails of the same person, where an answer counts too. */
  handles: string[];
}

/**
 * Whether there is an answer that is newer, or that reached the Mac later. The
 * date alone isn't enough, because the clock of either side can be wrong. An old
 * message that iCloud adds late can count by mistake. Then the user is only
 * asked for approval.
 */
export function isAnsweredSince(
  db: DatabaseSync,
  target: Target,
  { date, rowId, handles }: AnswerableSince,
  countryCode: string,
): boolean {
  return chatsOf(db, target, countryCode, handles).some(
    (chat) =>
      messagesInChat(db, chat.rowId, null, date, MAX_SCAN).some(
        (row) => row.date > date && isAnswer(row),
      ) ||
      (rowId !== null &&
        messagesInChatAfter(db, chat.rowId, rowId, MAX_SCAN).some(isAnswer)),
  );
}
