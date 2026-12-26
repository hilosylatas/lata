import type { DatabaseSync } from "node:sqlite";
import { normalizeHandle } from "../contacts/normalize.ts";
import { chatByRowId, type MessageRow, messagesAfter } from "../db/queries.ts";
import { isNoise } from "../filters.ts";
import { messageText } from "../tools/messages.ts";
import type { Target } from "./messages-app.ts";

const MAX_ROWS = 1000;

export type Outcome = "delivered" | "sent" | "failed" | "unconfirmed";

/** Returns null while Messages is still working on it. */
export function outcomeOf(
  row: Pick<MessageRow, "isDelivered" | "isSent" | "hasError">,
): Outcome | null {
  // Messages can add an error minutes after a text was delivered.
  if (row.isDelivered) return "delivered";
  if (row.isSent) return row.hasError ? "unconfirmed" : "sent";
  return row.hasError ? "failed" : null;
}

/**
 * Finds the message that a send created: new since `after`, in the right chat,
 * with the same text. `others` are messages known to come from other sends.
 */
export function findSent(
  db: DatabaseSync,
  sent: { after: number; target: Target; text: string },
  others: ReadonlySet<string>,
  countryCode: string,
): MessageRow | null {
  for (const row of messagesAfter(db, sent.after, MAX_ROWS)) {
    if (!row.isFromMe || isNoise(row) || others.has(row.guid)) continue;
    // A new message can take a moment to be linked to its chat.
    const chat = row.chatRowId === null ? null : chatByRowId(db, row.chatRowId);
    if (!chat || messageText(row) !== sent.text) continue;
    const matches =
      sent.target.kind === "group"
        ? chat.guid === sent.target.guid
        : !chat.isGroup &&
          normalizeHandle(chat.identifier, countryCode) === sent.target.handle;
    if (matches) return row;
  }
  return null;
}
