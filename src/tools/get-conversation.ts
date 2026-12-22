import {
  decodeChatId,
  decodeHistoryCursor,
  encodeHistoryCursor,
} from "../cursor.ts";
import { chatByGuid, messagesInChat } from "../db/queries.ts";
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
  },
): ConversationResult {
  const limit = args.limit ?? DEFAULT_LIMIT;
  const before =
    args.before === undefined ? null : decodeHistoryCursor(args.before);
  const guid = decodeChatId(args.chat);
  const isKnown = context.senders.check();

  return context.chatDb.read((db) => {
    const chat = guid === null ? null : chatByGuid(db, guid);
    // Same answer for unknown and denied chats, so a denied one isn't revealed.
    if (!chat || !context.chatFilter.allows(chat)) {
      throw new LataError(
        "Chat not found. Pass a chat_id from list_messages_since.",
      );
    }

    const formatter = new MessageFormatter(db, context, isKnown);
    const chatOutput = formatter.describeChat(chat);
    const withheld = new WithheldTally();
    const messages: MessageOutput[] = [];
    let position = before;
    let omitted = 0;
    let stopped = false;

    const rows = messagesInChat(db, chat.rowId, before, MAX_SCAN);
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
