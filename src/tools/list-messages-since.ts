import { decodeCursor, encodeCursor } from "../cursor.ts";
import { latestRowId, type MessageRow, messagesAfter } from "../db/queries.ts";
import { msToAppleTime } from "../decode/timestamp.ts";
import { LataError } from "../errors.ts";
import { type FilterTarget, matches } from "../saved-filters.ts";
import {
  type ChatOutput,
  DEFAULT_LIMIT,
  MAX_SCAN,
  MessageFormatter,
  type MessageOutput,
  type ToolContext,
  type WithheldOutput,
  WithheldTally,
} from "./messages.ts";

/** How long to wait for Messages to link a new message to its chat. */
const LINK_GRACE_NS = 60_000_000_000n;

export interface ListMessagesResult {
  messages: (MessageOutput & ChatOutput)[];
  next_cursor: string;
  has_more: boolean;
  /** Everything left out, including messages hidden by saved filters. */
  omitted: number;
  /** Messages hidden by each saved filter, keyed by filter id. */
  omitted_by_filter: Record<string, number>;
  /** Messages sent before sentAfter. Present only when that was given. */
  omitted_as_old?: number;
  /** Unknown senders who wrote. Their messages are not included. */
  withheld: WithheldOutput[];
}

function isAwaitingChatLink(row: MessageRow, now: bigint): boolean {
  // The date can be slightly ahead of this Mac's clock, so allow for both.
  const age = now - row.date;
  return row.chatRowId === null && age > -LINK_GRACE_NS && age < LINK_GRACE_NS;
}

export function listMessagesSince(
  context: ToolContext,
  args: {
    cursor?: string | undefined;
    limit?: number | undefined;
    /** Unix milliseconds. Leaves out older messages that arrive late. */
    sentAfter?: number | undefined;
  },
): ListMessagesResult {
  const limit = args.limit ?? DEFAULT_LIMIT;
  const start = args.cursor === undefined ? null : decodeCursor(args.cursor);
  const oldest =
    args.sentAfter === undefined ? null : msToAppleTime(args.sentAfter);
  const filters = context.savedFilters.list();
  const findFilter = (target: FilterTarget) =>
    filters.find((filter) =>
      matches(filter, target, context.defaultCountryCode),
    );
  const isKnown = context.senders.check();

  return context.chatDb.read((db) => {
    const latest = latestRowId(db);
    if (start === null) {
      return {
        messages: [],
        next_cursor: encodeCursor(latest),
        has_more: false,
        omitted: 0,
        omitted_by_filter: {},
        withheld: [],
      };
    }
    if (start > latest) {
      throw new LataError(
        "This cursor is newer than the Messages database, which may have been reset or restored. Omit the cursor to start from now.",
      );
    }

    const formatter = new MessageFormatter(
      db,
      context,
      isKnown,
      oldest,
      (target) => findFilter(target) !== undefined,
    );
    const withheld = new WithheldTally();
    const messages: ListMessagesResult["messages"] = [];
    const now = msToAppleTime(Date.now());
    let position = start;
    let omitted = 0;
    let omittedAsOld = 0;
    const omittedByFilter: Record<string, number> = {};
    let waiting = false;

    const rows = messagesAfter(db, start, MAX_SCAN);
    for (const row of rows) {
      if (messages.length === limit) break;
      if (isAwaitingChatLink(row, now)) {
        waiting = true;
        break;
      }
      position = row.rowId;
      // Settled messages with no chat are ones the user has deleted.
      const chat =
        row.chatRowId === null ? null : formatter.chat(row.chatRowId);
      const message =
        chat && context.chatFilter.allows(chat) ? formatter.message(row) : null;
      if (!chat || !message) {
        omitted += 1;
        continue;
      }
      if (oldest !== null && row.date < oldest) {
        omitted += 1;
        omittedAsOld += 1;
        continue;
      }
      const chatOutput = formatter.describeChat(chat);
      const show = row.isFromMe || isKnown(row.sender);
      const target = {
        sender: row.isFromMe ? null : row.sender,
        chatId: chatOutput.chat_id,
        // Filter results must not reveal what an unknown sender wrote.
        text: show ? message.text : null,
      };
      const hiddenBy = findFilter(target);
      if (hiddenBy) {
        omitted += 1;
        omittedByFilter[hiddenBy.id] = (omittedByFilter[hiddenBy.id] ?? 0) + 1;
      } else if (!show) {
        withheld.add(message, chatOutput);
      } else {
        messages.push({ ...message, ...chatOutput });
      }
    }

    const last = rows.at(-1);
    const hasMore =
      !waiting &&
      last !== undefined &&
      (position < last.rowId || rows.length === MAX_SCAN);
    return {
      messages,
      next_cursor: encodeCursor(position),
      has_more: hasMore,
      omitted,
      omitted_by_filter: omittedByFilter,
      ...(oldest !== null && { omitted_as_old: omittedAsOld }),
      withheld: withheld.list(),
    };
  });
}
