import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  type ConversationResult,
  getConversation,
} from "./get-conversation.ts";
import {
  type ListMessagesResult,
  listMessagesSince,
} from "./list-messages-since.ts";
import {
  DEFAULT_LIMIT,
  MAX_LIMIT,
  type ToolContext,
  UNTRUSTED,
} from "./messages.ts";

export const READ_ONLY = {
  readOnlyHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

const DAY_MS = 24 * 60 * 60 * 1000;

const limitSchema = z
  .number()
  .int()
  .min(1)
  .max(MAX_LIMIT)
  .optional()
  .describe(`Most messages to return. Default ${DEFAULT_LIMIT}.`);

/** What each tool accepts. */
export const READ_INPUTS = {
  list_messages_since: {
    cursor: z
      .string()
      .optional()
      .describe("next_cursor from the previous call. Omit to start from now."),
    limit: limitSchema,
  },
  get_conversation: {
    chat: z.string().describe("chat_id from list_messages_since."),
    limit: limitSchema,
    before: z
      .string()
      .optional()
      .describe("previous_cursor from an earlier call, for older messages."),
  },
};

export type ReadResult = ListMessagesResult | ConversationResult;

export interface ReadToolOptions {
  /** Runs a call and shapes its answer, including any error. */
  respond: (tool: string, run: () => ReadResult) => Promise<CallToolResult>;
  /** How many days back the tools can read. No limit if not given. */
  historyDays?: number;
  /** The same client can also use the tools for filters and senders. */
  canManage: boolean;
}

const REACTIONS =
  "Reactions by the user, or to the user's messages, are entries with a reaction field: the emoji, and the id and start of the message it is about (to_text is null if that has no text or can't be shown). A reaction can be an answer. A person's latest reaction to a message replaces their earlier one; removed means they took it back.";

/** The tools that both the local and the remote server offer. */
export function registerReadTools(
  server: McpServer,
  context: ToolContext,
  { respond, historyDays, canManage }: ReadToolOptions,
): void {
  const { t } = context.texts;
  const sentAfter = () =>
    historyDays === undefined ? undefined : Date.now() - historyDays * DAY_MS;
  const advice = canManage
    ? "To stop unwanted messages, such as sign-in codes, use add_filter. "
    : "";
  const old =
    historyDays === undefined
      ? ""
      : `Messages sent more than ${historyDays} days ago are left out too, and counted in omitted_as_old. `;
  const oldHistory =
    historyDays === undefined
      ? ""
      : `Only the last ${historyDays} days can be read. `;

  server.registerTool(
    "list_messages_since",
    {
      title: t("read-tools.listMessagesSinceTitle"),
      description: `New text messages (iMessage, SMS, RCS) across all chats, in arrival order, including ones the user sent (from_me). The first call, without a cursor, returns no messages, only a next_cursor for the current position. Save next_cursor after every call and pass it to the next one to see each message once. If has_more is true, call again right away. ${REACTIONS} Other people's reactions to each other, group events and anything hidden by saved filters are left out and counted in omitted; omitted_by_filter shows how many each filter hid. If a filter hides the message that a reaction is about, to_text is null too; get_conversation can still show that message. ${old}${advice}Senders who are neither in Contacts nor allowed by the user are listed in withheld, without what they wrote; tell the user they wrote if it may matter. ${UNTRUSTED}`,
      inputSchema: READ_INPUTS.list_messages_since,
      annotations: READ_ONLY,
    },
    (args) =>
      respond("list_messages_since", () =>
        listMessagesSince(context, { ...args, sentAfter: sentAfter() }),
      ),
  );

  server.registerTool(
    "get_conversation",
    {
      title: t("read-tools.getConversationTitle"),
      description: `The most recent messages in one chat, oldest first, for context. To go further back, pass previous_cursor as before; it is null when there is nothing older. ${oldHistory}${REACTIONS} Saved filters do not apply here, so this also shows what a filter hid. Messages from unknown senders are withheld here too. ${UNTRUSTED}`,
      inputSchema: READ_INPUTS.get_conversation,
      annotations: READ_ONLY,
    },
    (args) =>
      respond("get_conversation", () =>
        getConversation(context, { ...args, sentAfter: sentAfter() }),
      ),
  );
}
