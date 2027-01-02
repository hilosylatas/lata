import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { msToAppleTime } from "../../src/decode/timestamp.ts";

// Column names match macOS 27.3; only those lata uses are included.
const CHAT_SCHEMA = `
  PRAGMA journal_mode = WAL;
  CREATE TABLE message (
    ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL,
    text TEXT, attributedBody BLOB, handle_id INTEGER DEFAULT 0, service TEXT,
    date INTEGER, is_from_me INTEGER DEFAULT 0, error INTEGER DEFAULT 0,
    is_sent INTEGER DEFAULT 0, is_delivered INTEGER DEFAULT 0,
    schedule_type INTEGER DEFAULT 0,
    item_type INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0,
    associated_message_guid TEXT, associated_message_emoji TEXT,
    balloon_bundle_id TEXT, cache_has_attachments INTEGER DEFAULT 0,
    group_title TEXT, destination_caller_id TEXT);
  CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT);
  CREATE TABLE chat (
    ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL,
    style INTEGER, chat_identifier TEXT, display_name TEXT);
  CREATE TABLE attachment (
    ROWID INTEGER PRIMARY KEY AUTOINCREMENT, uti TEXT, mime_type TEXT,
    transfer_name TEXT, hide_attachment INTEGER DEFAULT 0);
  CREATE TABLE chat_message_join (
    chat_id INTEGER, message_id INTEGER, message_date INTEGER,
    PRIMARY KEY (chat_id, message_id));
  CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
  CREATE TABLE message_attachment_join (
    message_id INTEGER, attachment_id INTEGER);`;

const CONTACTS_SCHEMA = `
  CREATE TABLE ZABCDRECORD (
    Z_PK INTEGER PRIMARY KEY, ZFIRSTNAME VARCHAR, ZLASTNAME VARCHAR,
    ZNICKNAME VARCHAR, ZORGANIZATION VARCHAR,
    ZCONTAINERWHERECONTACTISME INTEGER);
  CREATE TABLE ZABCDPHONENUMBER (ZOWNER INTEGER, ZFULLNUMBER VARCHAR);
  CREATE TABLE ZABCDEMAILADDRESS (ZOWNER INTEGER, ZADDRESS VARCHAR);`;

export interface FixtureMessage {
  text?: string | null;
  body?: Uint8Array;
  sender?: number;
  /** One chat, several, or null for a message with no chat link. */
  chat: number | number[] | null;
  at?: string;
  columns?: Record<string, SQLInputValue>;
  attachments?: { mime: string; hidden?: boolean }[];
}

export interface FixtureContact {
  first?: string;
  last?: string;
  organization?: string;
  phones?: string[];
  emails?: string[];
  /** The user's own card. */
  isUser?: boolean;
}

/** Builds throwaway Messages and Contacts databases with invented data. */
export class Fixture {
  readonly dir = mkdtempSync(join(tmpdir(), "lata-test-"));
  readonly chatDbPath = join(this.dir, "chat.db");
  readonly addressBookDir = join(this.dir, "AddressBook");
  readonly filtersPath = join(this.dir, "lata", "filters.json");
  readonly allowedSendersPath = join(this.dir, "lata", "allowed-senders.json");
  readonly allowedRecipientsPath = join(
    this.dir,
    "lata",
    "allowed-recipients.json",
  );
  readonly outboxPath = join(this.dir, "lata", "outbox.db");
  /** The hostname that hilo serves. */
  readonly host = "mac.example.test";
  readonly accessPath = `${this.chatDbPath}.access`;
  readonly db = new DatabaseSync(this.chatDbPath);
  #count = 0;

  constructor() {
    this.db.exec(CHAT_SCHEMA);
    // As after hilo's command. Without it, remote agents have no access.
    writeFileSync(this.accessPath, JSON.stringify({ on_for: this.host }));
  }

  get env(): Record<string, string> {
    return {
      LATA_CHAT_DB: this.chatDbPath,
      LATA_ADDRESS_BOOK_DIR: this.addressBookDir,
      LATA_FILTERS_FILE: this.filtersPath,
      LATA_ALLOWED_SENDERS_FILE: this.allowedSendersPath,
      LATA_ALLOWED_RECIPIENTS_FILE: this.allowedRecipientsPath,
      LATA_OUTBOX_FILE: this.outboxPath,
      LATA_REMOTE_HOST: this.host,
      // Not the language of the Mac that runs the tests.
      LATA_LANGUAGE: "en",
    };
  }

  handle(id: string): number {
    return this.#insert("handle", { id });
  }

  chat(options: {
    identifier: string;
    members: number[];
    group?: boolean;
    name?: string;
    guid?: string;
  }): number {
    const { identifier, members, group = false, name = null } = options;
    const chat = this.#insert("chat", {
      guid: options.guid ?? `any;${group ? "+" : "-"};${identifier}`,
      style: group ? 43 : 45,
      chat_identifier: identifier,
      display_name: name,
    });
    for (const handle of members) {
      this.#insert("chat_handle_join", { chat_id: chat, handle_id: handle });
    }
    return chat;
  }

  message(options: FixtureMessage): number {
    this.#count += 1;
    const at = options.at ? Date.parse(options.at) : Date.now();
    const date = msToAppleTime(at) + BigInt(this.#count);
    const attachments = options.attachments ?? [];
    const message = this.#insert("message", {
      guid: `message-${this.#count}`,
      text: options.text ?? null,
      attributedBody: options.body ?? null,
      handle_id: options.sender ?? 0,
      service: "iMessage",
      date,
      cache_has_attachments: attachments.length > 0 ? 1 : 0,
      ...options.columns,
    });
    for (const chat of options.chat === null ? [] : [options.chat].flat()) {
      this.link(chat, message, date);
    }
    for (const { mime, hidden } of attachments) {
      const attachment = this.#insert("attachment", {
        mime_type: mime,
        hide_attachment: hidden ? 1 : 0,
      });
      this.#insert("message_attachment_join", {
        message_id: message,
        attachment_id: attachment,
      });
    }
    return message;
  }

  /** As Messages stores it, with text that quotes the original. */
  reaction(
    options: Omit<FixtureMessage, "text" | "body"> & {
      to: number;
      type?: number;
      emoji?: string;
      prefix?: string;
    },
  ): number {
    const { to, type = 2001, emoji = null, prefix = "p:0/", ...rest } = options;
    const target = this.db
      .prepare("SELECT guid, text FROM message WHERE ROWID = ?")
      .get(to);
    return this.message({
      ...rest,
      text: `Liked “${target?.text}”`,
      columns: {
        associated_message_type: type,
        associated_message_guid: `${prefix}${target?.guid}`,
        associated_message_emoji: emoji,
        ...rest.columns,
      },
    });
  }

  link(chat: number, message: number, date = msToAppleTime(Date.now())): void {
    this.#insert("chat_message_join", {
      chat_id: chat,
      message_id: message,
      message_date: date,
    });
  }

  contacts(account: string, people: FixtureContact[]): void {
    const dir = join(this.addressBookDir, "Sources", account);
    mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(join(dir, "AddressBook-v22.abcddb"));
    db.exec(CONTACTS_SCHEMA);
    people.forEach((person, index) => {
      const owner = index + 1;
      db.prepare("INSERT INTO ZABCDRECORD VALUES (?, ?, ?, NULL, ?, ?)").run(
        owner,
        person.first ?? null,
        person.last ?? null,
        person.organization ?? null,
        person.isUser ? 1 : null,
      );
      for (const phone of person.phones ?? []) {
        db.prepare("INSERT INTO ZABCDPHONENUMBER VALUES (?, ?)").run(
          owner,
          phone,
        );
      }
      for (const email of person.emails ?? []) {
        db.prepare("INSERT INTO ZABCDEMAILADDRESS VALUES (?, ?)").run(
          owner,
          email,
        );
      }
    });
    db.close();
  }

  cleanup(): void {
    this.db.close();
    rmSync(this.dir, { recursive: true });
  }

  #insert(table: string, row: Record<string, SQLInputValue>): number {
    const columns = Object.keys(row);
    const result = this.db
      .prepare(
        `INSERT INTO ${table} (${columns.join(", ")})
         VALUES (${columns.map(() => "?").join(", ")})`,
      )
      .run(...Object.values(row));
    return Number(result.lastInsertRowid);
  }
}
