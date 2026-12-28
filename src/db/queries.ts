import type { DatabaseSync } from "node:sqlite";
import type { HistoryPosition } from "../cursor.ts";

export interface Chat {
  rowId: number;
  guid: string;
  /** Phone number or email for a direct chat; an internal id for a group. */
  identifier: string;
  displayName: string | null;
  isGroup: boolean;
}

export interface MessageRow {
  rowId: number;
  guid: string;
  text: string | null;
  attributedBody: Uint8Array | null;
  /** Nanoseconds since 2001-01-01 UTC. */
  date: bigint;
  service: string | null;
  isFromMe: boolean;
  hasError: boolean;
  isSent: boolean;
  isDelivered: boolean;
  isScheduled: boolean;
  itemType: number;
  associatedType: number;
  /** The message a reaction is about, with a prefix. See decodeReaction. */
  associatedGuid: string | null;
  associatedEmoji: string | null;
  hasBalloon: boolean;
  hasAttachments: boolean;
  sender: string | null;
  /** Position in its chat's date order; set only by messagesInChat. */
  chatDate: bigint;
  /** Null when the message was deleted, or is not linked to its chat yet. */
  chatRowId: number | null;
}

const GROUP_STYLE = 43;

const MESSAGE_COLUMNS = `
  m.ROWID AS rowId, m.guid, m.text, m.attributedBody, m.date, m.service,
  m.is_from_me AS isFromMe, m.error, m.is_sent AS isSent,
  m.is_delivered AS isDelivered,
  m.schedule_type AS scheduleType, m.item_type AS itemType,
  m.associated_message_type AS associatedType,
  m.associated_message_guid AS associatedGuid,
  m.associated_message_emoji AS associatedEmoji,
  m.balloon_bundle_id IS NOT NULL AS hasBalloon,
  m.cache_has_attachments AS hasAttachments, h.id AS sender`;

type RawRow = Record<string, unknown>;

function toMessage(row: RawRow): MessageRow {
  return {
    rowId: Number(row.rowId),
    guid: row.guid as string,
    text: row.text as string | null,
    attributedBody: row.attributedBody as Uint8Array | null,
    date: (row.date as bigint | null) ?? 0n,
    service: row.service as string | null,
    isFromMe: Boolean(row.isFromMe),
    hasError: Boolean(row.error),
    isSent: Boolean(row.isSent),
    isDelivered: Boolean(row.isDelivered),
    isScheduled: Boolean(row.scheduleType),
    itemType: Number(row.itemType),
    associatedType: Number(row.associatedType),
    associatedGuid: row.associatedGuid as string | null,
    associatedEmoji: row.associatedEmoji as string | null,
    hasBalloon: Boolean(row.hasBalloon),
    hasAttachments: Boolean(row.hasAttachments),
    sender: row.sender as string | null,
    chatDate: (row.chatDate as bigint | null) ?? 0n,
    chatRowId: row.chatRowId == null ? null : Number(row.chatRowId),
  };
}

/** The highest message row id ever assigned, even if since deleted. */
export function latestRowId(db: DatabaseSync): number {
  const row = db
    .prepare(
      `SELECT max(
         coalesce((SELECT max(ROWID) FROM message), 0),
         coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'message'), 0)
       ) AS latest`,
    )
    .get();
  return Number(row?.latest);
}

/** Messages in arrival order. The subquery keeps it to one row per message. */
export function messagesAfter(
  db: DatabaseSync,
  rowId: number,
  limit: number,
): MessageRow[] {
  const statement = db.prepare(
    `SELECT ${MESSAGE_COLUMNS},
       (SELECT min(j.chat_id) FROM chat_message_join j
        WHERE j.message_id = m.ROWID) AS chatRowId
     FROM message m LEFT JOIN handle h ON h.ROWID = m.handle_id
     WHERE m.ROWID > ? ORDER BY m.ROWID LIMIT ?`,
  );
  statement.setReadBigInts(true);
  return statement.all(rowId, limit).map(toMessage);
}

/**
 * One chat's messages, newest first. This is date order rather than arrival
 * order, because iCloud sync adds old messages long after they were sent. The
 * chat's date for a message can be missing or differ from the message's own,
 * so `oldest` goes by the message's.
 */
export function messagesInChat(
  db: DatabaseSync,
  chatRowId: number,
  before: HistoryPosition | null,
  oldest: bigint | null,
  limit: number,
): MessageRow[] {
  const statement = db.prepare(
    `SELECT ${MESSAGE_COLUMNS}, j.chat_id AS chatRowId,
       coalesce(j.message_date, 0) AS chatDate
     FROM chat_message_join j
     JOIN message m ON m.ROWID = j.message_id
     LEFT JOIN handle h ON h.ROWID = m.handle_id
     WHERE j.chat_id = ?
       ${before ? "AND (coalesce(j.message_date, 0), j.message_id) < (?, ?)" : ""}
       ${oldest === null ? "" : "AND m.date >= ?"}
     ORDER BY coalesce(j.message_date, 0) DESC, j.message_id DESC LIMIT ?`,
  );
  statement.setReadBigInts(true);
  const position = before ? [before.date, before.rowId] : [];
  const since = oldest === null ? [] : [oldest];
  return statement.all(chatRowId, ...position, ...since, limit).map(toMessage);
}

export function messageByGuid(
  db: DatabaseSync,
  guid: string,
): MessageRow | null {
  const statement = db.prepare(
    `SELECT ${MESSAGE_COLUMNS}, NULL AS chatRowId
     FROM message m LEFT JOIN handle h ON h.ROWID = m.handle_id
     WHERE m.guid = ?`,
  );
  statement.setReadBigInts(true);
  const row = statement.get(guid);
  return row ? toMessage(row) : null;
}

/** What one chat got since a row, in arrival order. */
export function messagesInChatAfter(
  db: DatabaseSync,
  chatRowId: number,
  after: number,
  limit: number,
): MessageRow[] {
  const statement = db.prepare(
    `SELECT ${MESSAGE_COLUMNS}, j.chat_id AS chatRowId
     FROM chat_message_join j
     JOIN message m ON m.ROWID = j.message_id
     LEFT JOIN handle h ON h.ROWID = m.handle_id
     WHERE j.chat_id = ? AND j.message_id > ?
     ORDER BY j.message_id LIMIT ?`,
  );
  statement.setReadBigInts(true);
  return statement.all(chatRowId, after, limit).map(toMessage);
}

/** Every address of the user's that a message was sent to or from. */
export function ownAddresses(db: DatabaseSync): string[] {
  return db
    .prepare(
      `SELECT DISTINCT destination_caller_id AS address FROM message
       WHERE destination_caller_id <> ''`,
    )
    .all()
    .map(({ address }) => address as string);
}

/** Returns null if the message is not in this chat, even if it is in another. */
export function messageInChat(
  db: DatabaseSync,
  guid: string,
  chatRowId: number,
): MessageRow | null {
  const statement = db.prepare(
    `SELECT ${MESSAGE_COLUMNS}, j.chat_id AS chatRowId
     FROM message m
     JOIN chat_message_join j ON j.message_id = m.ROWID AND j.chat_id = ?
     LEFT JOIN handle h ON h.ROWID = m.handle_id
     WHERE m.guid = ?`,
  );
  statement.setReadBigInts(true);
  const row = statement.get(chatRowId, guid);
  return row ? toMessage(row) : null;
}

/**
 * Whether anything in a chat was sent at or after a date. It goes through
 * recent messages, not the chat's own, so that the time it takes doesn't show
 * whether a quiet chat exists. CROSS JOIN makes SQLite keep that order.
 */
export function hasMessageSince(
  db: DatabaseSync,
  chatRowId: number,
  date: bigint,
): boolean {
  const row = db
    .prepare(
      `SELECT 1 FROM message m
       CROSS JOIN chat_message_join j
         ON j.message_id = m.ROWID AND j.chat_id = ?
       WHERE m.date >= ? LIMIT 1`,
    )
    .get(chatRowId, date);
  return row !== undefined;
}

function toChat(row: RawRow | undefined): Chat | null {
  if (!row) return null;
  return {
    rowId: Number(row.rowId),
    guid: row.guid as string,
    identifier: (row.identifier as string | null) ?? "",
    displayName: (row.displayName as string | null) || null,
    isGroup: Number(row.style) === GROUP_STYLE,
  };
}

const CHAT_SQL = `
  SELECT ROWID AS rowId, guid, chat_identifier AS identifier,
         display_name AS displayName, style
  FROM chat`;

export function chatByRowId(db: DatabaseSync, rowId: number): Chat | null {
  return toChat(db.prepare(`${CHAT_SQL} WHERE ROWID = ?`).get(rowId));
}

export function chatByGuid(db: DatabaseSync, guid: string): Chat | null {
  return toChat(db.prepare(`${CHAT_SQL} WHERE guid = ?`).get(guid));
}

/** Direct chats with anyone. */
export function allDirectChats(db: DatabaseSync): Chat[] {
  return db
    .prepare(`${CHAT_SQL} WHERE style <> ?`)
    .all(GROUP_STYLE)
    .map(toChat)
    .filter((chat) => chat !== null);
}

/** When a chat was last used. Zero if never. */
export function lastUsed(db: DatabaseSync, chatRowId: number): bigint {
  const statement = db.prepare(
    "SELECT max(message_date) AS date FROM chat_message_join WHERE chat_id = ?",
  );
  statement.setReadBigInts(true);
  return (statement.get(chatRowId)?.date as bigint | null) ?? 0n;
}

/**
 * Who set the group's current name, from the latest rename in its history.
 * Returns undefined if no rename matches the current name, and null if the
 * user renamed it: Messages records the user's renames with no sender and
 * without is_from_me (checked on macOS 27.3).
 */
export function chatNameSetter(
  db: DatabaseSync,
  chat: Chat,
): string | null | undefined {
  const row = db
    .prepare(
      `SELECT m.group_title AS title, h.id AS sender
       FROM chat_message_join j
       JOIN message m ON m.ROWID = j.message_id
       LEFT JOIN handle h ON h.ROWID = m.handle_id
       WHERE j.chat_id = ? AND m.item_type = 2 AND m.group_title IS NOT NULL
       ORDER BY j.message_date DESC, j.message_id DESC LIMIT 1`,
    )
    .get(chat.rowId);
  if (!row || row.title !== chat.displayName) return undefined;
  return (row.sender as string | null) ?? null;
}

export function chatParticipants(db: DatabaseSync, rowId: number): string[] {
  return db
    .prepare(
      `SELECT DISTINCT h.id FROM chat_handle_join j
       JOIN handle h ON h.ROWID = j.handle_id
       WHERE j.chat_id = ? ORDER BY h.ROWID`,
    )
    .all(rowId)
    .map((row) => row.id as string);
}

/** How often someone wrote and when, without what they wrote. */
export interface SenderHistory {
  direct: number;
  groups: number;
  /** Nanoseconds since 2001-01-01 UTC. Null if they never wrote. */
  last: bigint | null;
}

/**
 * Looks someone up by any handle that `isSender` accepts, because Messages can
 * have several for the same number. It never reads what a message says.
 */
export function senderHistory(
  db: DatabaseSync,
  isSender: (handle: string) => boolean,
  {
    oldest = 0n,
    isIncluded = () => true,
  }: { oldest?: bigint; isIncluded?: (chat: Chat) => boolean } = {},
): SenderHistory {
  const handles = db
    .prepare("SELECT ROWID AS rowId, id FROM handle WHERE id IS NOT NULL")
    .all()
    .filter(({ id }) => isSender(id as string))
    .map(({ rowId }) => Number(rowId));
  // Without reactions and group events, like isNoise.
  const statement = db.prepare(
    `SELECT chatRowId, count(*) AS count, max(date) AS last FROM (
       SELECT m.date, (SELECT min(j.chat_id) FROM chat_message_join j
                       WHERE j.message_id = m.ROWID) AS chatRowId
       FROM message m
       WHERE m.handle_id IN (SELECT value FROM json_each(?))
         AND m.is_from_me = 0 AND coalesce(m.item_type, 0) = 0
         AND coalesce(m.associated_message_type, 0) < 1000 AND m.date >= ?)
     WHERE chatRowId IS NOT NULL GROUP BY chatRowId`,
  );
  statement.setReadBigInts(true);
  const history: SenderHistory = { direct: 0, groups: 0, last: null };
  for (const row of statement.all(JSON.stringify(handles), oldest)) {
    const chat = chatByRowId(db, Number(row.chatRowId));
    if (!chat || !isIncluded(chat)) continue;
    history[chat.isGroup ? "groups" : "direct"] += Number(row.count);
    const last = row.last as bigint;
    if (history.last === null || last > history.last) history.last = last;
  }
  return history;
}

/** MIME types of visible attachments. Link-preview payloads are hidden. */
export function attachmentTypes(db: DatabaseSync, rowId: number): string[] {
  return db
    .prepare(
      `SELECT coalesce(a.mime_type, a.uti, 'unknown') AS type
       FROM message_attachment_join j
       JOIN attachment a ON a.ROWID = j.attachment_id
       WHERE j.message_id = ? AND coalesce(a.hide_attachment, 0) = 0
         AND coalesce(a.transfer_name, '') NOT LIKE '%.pluginPayloadAttachment'
       ORDER BY a.ROWID`,
    )
    .all(rowId)
    .map((row) => row.type as string);
}
