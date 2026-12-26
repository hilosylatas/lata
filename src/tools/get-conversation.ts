import {
  decodeChatId,
  decodeHistoryCursor,
  encodeHistoryCursor,
} from "../cursor.ts";
import { chatByGuid, hasMessageSince, messagesInChat } from "../db/queries.ts";
import { msToAppleTime } from "../decode/timestamp.ts";
import { LataError } from "../errors.ts";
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

export interface ConversationResult extends ChatOutput {
  messages: MessageOutput[];
  /** Pass as `before` to get older messages. Null at the start of the chat. */
  previous_cursor: string | null;
  omitted: number;
  /** Unknown senders who wrote. Their messages are not included. */
  withheld: WithheldOutput[];
}

export function getConversation(
  context: ToolContext,
  args: {
    chat: string;
    limit?: number | undefined;
    before?: string | undefined;
    /** Unix milliseconds. Nothing sent before this can be read. */
    sentAfter?: number | undefined;
  },
): ConversationResult {
  const limit = args.limit ?? DEFAULT_LIMIT;
  const before =
    args.before === undefined ? null : decodeHistoryCursor(args.before);
  const oldest =
    args.sentAfter === undefined ? null : msToAppleTime(args.sentAfter);
  const guid = decodeChatId(args.chat);
  const isKnown = context.senders.check();

  return context.chatDb.read((db) => {
    const found = guid === null ? null : chatByGuid(db, guid);
    const chat = found && context.chatFilter.allows(found) ? found : null;
    // Same answer for unknown, denied and quiet chats, after the same work. Ids
    // can be guessed, so this must not reveal that one of the others exists.
    const isRecent =
      oldest === null || hasMessageSince(db, chat?.rowId ?? -1, oldest);
    if (!chat || !isRecent) {
      throw new LataError(
        "Chat not found. Pass a chat_id from list_messages_since.",
      );
    }

    const formatter = new MessageFormatter(db, context, isKnown, oldest);
    const chatOutput = formatter.describeChat(chat);
    const withheld = new WithheldTally();
    const messages: MessageOutput[] = [];
    let position = before;
    let omitted = 0;
    let stopped = false;

    const rows = messagesInChat(db, chat.rowId, before, oldest, MAX_SCAN);
    for (const row of rows) {
      if (messages.length === limit) {
        stopped = true;
        break;
      }
      position = { date: row.chatDate, rowId: row.rowId };
      const message = formatter.message(row);
      if (!message) omitted += 1;
      else if (row.isFromMe || isKnown(row.sender)) messages.push(message);
      else withheld.add(message, chatOutput);
    }

    const hasOlder = stopped || rows.length === MAX_SCAN;
    return {
      ...chatOutput,
      messages: messages.reverse(),
      previous_cursor:
        hasOlder && position ? encodeHistoryCursor(position) : null,
      omitted,
      withheld: withheld.list(),
    };
  });
}
