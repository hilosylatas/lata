import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { LataError } from "../errors.ts";
import type { Target } from "./messages-app.ts";
import type { Outcome } from "./verify.ts";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** A text that waits longer than this is no longer worth sending. */
const EXPIRES_MS = DAY_MS;
/** How long results are kept, and a request_id is remembered. */
const KEEP_MS = 30 * DAY_MS;
/** The process sending a text checks in far more often than this. */
const STALE_MS = 60_000;

const SCHEMA = `
  PRAGMA secure_delete = ON;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS request (
    id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL,
    waiting TEXT, approved INTEGER NOT NULL DEFAULT 0, paused TEXT,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    resumed_at INTEGER NOT NULL DEFAULT 0) STRICT;
  CREATE TABLE IF NOT EXISTS item (
    id INTEGER PRIMARY KEY,
    request_id TEXT NOT NULL REFERENCES request (id) ON DELETE CASCADE,
    kind TEXT NOT NULL, target TEXT NOT NULL, text TEXT,
    state TEXT NOT NULL DEFAULT 'queued', service TEXT, guid TEXT,
    baseline INTEGER, owner TEXT, touched_at INTEGER, settled_at INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS item_request ON item (request_id);
  CREATE INDEX IF NOT EXISTS item_state ON item (state);
  CREATE TABLE IF NOT EXISTS gap (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL) STRICT;
  INSERT OR IGNORE INTO gap VALUES (1, 0, 0);`;

/** Why a request needs the user's approval. */
export type Waiting = "approval" | "hourly_limit";
/** Why a request has stopped. */
export type Paused =
  "by_user" | "repeated_failures" | "not_permitted" | "messages_unreadable";
export type ItemState =
  Outcome | "queued" | "sending" | "cancelled" | "expired";

export interface Item {
  id: number;
  requestId: string;
  target: Target;
  /** Null once the text is no longer needed. */
  text: string | null;
  state: ItemState;
  service: string | null;
  /** The message it became. */
  guid: string | null;
  /** The last message before it was sent. Null if it never got that far. */
  baseline: number | null;
}

export interface Request {
  id: string;
  waiting: Waiting | null;
  paused: Paused | null;
  createdAt: number;
  expiresAt: number;
  items: Item[];
}

type Row = Record<string, SQLInputValue>;

function toItem(row: Row): Item {
  const target = row.target as string;
  return {
    id: Number(row.id),
    requestId: row.request_id as string,
    target:
      row.kind === "group"
        ? { kind: "group", guid: target }
        : { kind: "person", handle: target },
    text: row.text as string | null,
    state: row.state as ItemState,
    service: row.service as string | null,
    guid: row.guid as string | null,
    baseline: row.baseline === null ? null : Number(row.baseline),
  };
}

const idOf = (target: Target) =>
  target.kind === "group" ? target.guid : target.handle;

/**
 * Texts waiting to be sent, and what became of them. Several lata processes
 * can share it, so each change is a transaction, and a text belongs to the
 * process that claimed it. A text is deleted as soon as it has been dealt with.
 */
export class Outbox {
  readonly #path: string;
  readonly #now: () => number;
  #db: DatabaseSync | null = null;

  constructor(path: string, now: () => number = Date.now) {
    this.#path = path;
    this.#now = now;
  }

  close(): void {
    this.#db?.close();
    this.#db = null;
  }

  /**
   * Adds a request, or finds the one already made with the same key. A request
   * that is free goes out without approval, unless there have been too many.
   */
  add(options: {
    key: string;
    items: { target: Target; text: string }[];
    isFree: boolean;
    freePerHour: number;
  }): { id: string; isNew: boolean } {
    const { key, items, isFree, freePerHour } = options;
    const content = items.map(({ target, text }) => [
      target.kind,
      idOf(target),
      text,
    ]);
    const fingerprint = createHash("sha256")
      .update(JSON.stringify(content))
      .digest("hex");
    return this.#change((db) => {
      const now = this.#now();
      db.prepare(
        `DELETE FROM request WHERE created_at < ? AND NOT EXISTS (
           SELECT 1 FROM item WHERE request_id = request.id
           AND state IN ('queued', 'sending'))`,
      ).run(now - KEEP_MS);
      const existing = db
        .prepare("SELECT id, fingerprint FROM request WHERE key = ?")
        .get(key);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw new LataError(
            "That request_id was already used for different texts. Use a new one.",
          );
        }
        return { id: existing.id as string, isNew: false };
      }
      const recent = db
        .prepare(
          `SELECT count(*) AS n FROM item JOIN request r ON r.id = request_id
           WHERE r.waiting IS NULL AND r.approved = 0 AND r.created_at > ?
             AND state NOT IN ('cancelled', 'expired')`,
        )
        .get(now - HOUR_MS);
      const isOver = Number(recent?.n) + items.length > freePerHour;
      const waiting = !isFree ? "approval" : isOver ? "hourly_limit" : null;
      const id = randomUUID();
      db.prepare(
        `INSERT INTO request (id, key, fingerprint, waiting, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(id, key, fingerprint, waiting, now, now + EXPIRES_MS);
      const insert = db.prepare(
        "INSERT INTO item (request_id, kind, target, text) VALUES (?, ?, ?, ?)",
      );
      for (const { target, text } of items) {
        insert.run(id, target.kind, idOf(target), text);
      }
      return { id, isNew: true };
    });
  }

  get(id: string): Request {
    const db = this.#open();
    this.#expire(db);
    const row = db.prepare("SELECT * FROM request WHERE id = ?").get(id);
    if (!row) throw new LataError("No send has that send_id.");
    const items = db
      .prepare("SELECT * FROM item WHERE request_id = ? ORDER BY id")
      .all(id) as Row[];
    return {
      id,
      waiting: row.waiting as Waiting | null,
      paused: row.paused as Paused | null,
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
      items: items.map(toItem),
    };
  }

  /** Requests with something left to send, oldest first. */
  open(): Request[] {
    const db = this.#open();
    this.#expire(db);
    return db
      .prepare(
        `SELECT id FROM request WHERE id IN (
           SELECT request_id FROM item WHERE state IN ('queued', 'sending'))
         ORDER BY created_at`,
      )
      .all()
      .map(({ id }) => this.get(id as string));
  }

  approve(id: string): void {
    this.#change((db) => {
      this.#expire(db);
      const now = this.#now();
      const { changes } = db
        .prepare(
          `UPDATE request SET waiting = NULL, approved = 1, expires_at = ?
           WHERE id = ? AND waiting IS NOT NULL AND EXISTS (
             SELECT 1 FROM item WHERE request_id = request.id
             AND state = 'queued')`,
        )
        .run(now + EXPIRES_MS, id);
      if (changes === 0) {
        throw new LataError(
          "Nothing with that send_id is waiting for approval.",
        );
      }
    });
  }

  /**
   * Cancels what hasn't been handed to Messages, in one request or in all.
   * Returns how many texts.
   */
  cancel(id: string | null): number {
    return this.#change((db) => {
      // A text being sent can't be stopped, but this stops its fallback.
      db.prepare(
        "UPDATE request SET paused = 'by_user' WHERE id = coalesce(?, id)",
      ).run(id);
      const { changes } = db
        .prepare(
          `UPDATE item SET state = 'cancelled', text = NULL, settled_at = ?
           WHERE request_id = coalesce(?, request_id) AND state = 'queued'`,
        )
        .run(this.#now(), id);
      return Number(changes);
    });
  }

  /** Whether to try another service, after a text has failed. */
  canRetry(item: Item): boolean {
    const request = this.#open()
      .prepare("SELECT paused FROM request WHERE id = ?")
      .get(item.requestId);
    return request?.paused !== "by_user";
  }

  pause(id: string, reason: Paused): void {
    this.#change((db) => this.#pause(db, id, reason));
  }

  resume(id: string): void {
    this.#change((db) =>
      db
        .prepare(
          "UPDATE request SET paused = NULL, resumed_at = ? WHERE id = ?",
        )
        .run(this.#now(), id),
    );
  }

  /**
   * Takes the next text to send, if it is time for one. Single texts go ahead
   * of batches. A request can have only so many texts without a result yet, so
   * that a batch can't run far ahead of its failures.
   */
  claim(owner: string, gapMs: number, maxUnsettled: number): Item | null {
    return this.#change((db) => {
      const now = this.#now();
      this.#expire(db);
      if (this.#isWaiting(db)) return null;
      const row = db
        .prepare(
          `SELECT i.* FROM item i JOIN request r ON r.id = i.request_id
           WHERE i.state = 'queued' AND r.waiting IS NULL AND r.paused IS NULL
             AND (SELECT count(*) FROM item WHERE request_id = r.id
                  AND state = 'sending') < ?
             -- Otherwise one message could count as the result of both.
             AND NOT EXISTS (
               SELECT 1 FROM item same WHERE same.state = 'sending'
               AND same.kind = i.kind AND same.target = i.target
               AND same.text = i.text)
           ORDER BY (SELECT count(*) FROM item WHERE request_id = r.id) > 1,
             r.created_at, i.id
           LIMIT 1`,
        )
        .get(maxUnsettled) as Row | undefined;
      if (!row) return null;
      db.prepare(
        `UPDATE item SET state = 'sending', owner = ?, touched_at = ?,
           baseline = NULL WHERE id = ?`,
      ).run(owner, now, row.id as number);
      this.#wait(db, gapMs);
      return toItem({ ...row, state: "sending", baseline: null });
    });
  }

  /** Shows that a text is still being worked on. False if it was taken over. */
  touch(item: Item, owner: string): boolean {
    return this.#change(
      (db) =>
        db
          .prepare(
            `UPDATE item SET touched_at = ?
             WHERE id = ? AND owner = ? AND state = 'sending'`,
          )
          .run(this.#now(), item.id, owner).changes === 1,
    );
  }

  /**
   * Must be saved before Messages is asked to send, because a text without a
   * baseline counts as never sent. The next text waits its turn again.
   */
  begin(item: Item, owner: string, baseline: number, gapMs: number): boolean {
    return this.#change((db) => {
      const now = this.#now();
      const { changes } = db
        .prepare(
          `UPDATE item SET baseline = ?, touched_at = ?
           WHERE id = ? AND owner = ? AND state = 'sending'`,
        )
        .run(baseline, now, item.id, owner);
      if (changes === 1) this.#wait(db, gapMs);
      return changes === 1;
    });
  }

  /** Puts back a text that certainly wasn't sent. A reason pauses its request. */
  release(item: Item, owner: string, reason: Paused | null): void {
    this.#change((db) => {
      const { changes } = db
        .prepare(
          `UPDATE item SET state = 'queued', owner = NULL, baseline = NULL
           WHERE id = ? AND owner = ? AND state = 'sending'`,
        )
        .run(item.id, owner);
      if (changes === 1 && reason) this.#pause(db, item.requestId, reason);
    });
  }

  /** Records a result, and pauses the request if too many have gone wrong. */
  settle(
    item: Item,
    owner: string,
    result: { outcome: Outcome; service: string | null; guid: string | null },
    pauseAfter: number,
  ): void {
    this.#change((db) => {
      const { changes } = db
        .prepare(
          `UPDATE item SET state = ?, service = ?, guid = ?, text = NULL,
             settled_at = ? WHERE id = ? AND owner = ? AND state = 'sending'`,
        )
        .run(
          result.outcome,
          result.service,
          result.guid,
          this.#now(),
          item.id,
          owner,
        );
      if (changes === 0) return;
      const latest = db
        .prepare(
          `SELECT i.state FROM item i JOIN request r ON r.id = i.request_id
           WHERE r.id = ? AND i.settled_at >= r.resumed_at
             AND i.state IN ('delivered', 'sent', 'failed', 'unconfirmed')
           ORDER BY i.settled_at DESC, i.id DESC LIMIT ?`,
        )
        .all(item.requestId, pauseAfter);
      const wentWrong = latest.every(
        ({ state }) => state === "failed" || state === "unconfirmed",
      );
      if (latest.length === pauseAfter && wentWrong) {
        this.#pause(db, item.requestId, "repeated_failures");
      }
    });
  }

  /** Corrects a result that Messages changed later. */
  correct(item: Item, outcome: Outcome): void {
    this.#change((db) =>
      db
        .prepare("UPDATE item SET state = ? WHERE id = ? AND guid = ?")
        .run(outcome, item.id, item.guid),
    );
  }

  /**
   * Takes over texts whose process has stopped. Those that never reached
   * Messages go back in the queue. The caller must find out about the rest,
   * and never send them again. `active` are ones the caller is working on,
   * which look abandoned after the Mac has been asleep.
   */
  recover(owner: string, active: ReadonlySet<number>): Item[] {
    return this.#change((db) => {
      const now = this.#now();
      const stale = db
        .prepare(
          "SELECT * FROM item WHERE state = 'sending' AND touched_at < ?",
        )
        .all(now - STALE_MS)
        .map((row) => toItem(row as Row))
        .filter(({ id }) => !active.has(id));
      const update = db.prepare(
        "UPDATE item SET state = ?, owner = ?, touched_at = ? WHERE id = ?",
      );
      for (const { id, baseline } of stale) {
        if (baseline === null) update.run("queued", null, now, id);
        else update.run("sending", owner, now, id);
      }
      return stale.filter(({ baseline }) => baseline !== null);
    });
  }

  /** Messages that are already the result of a text. */
  knownGuids(): Set<string> {
    return new Set(
      this.#open()
        .prepare("SELECT guid FROM item WHERE guid IS NOT NULL")
        .all()
        .map(({ guid }) => guid as string),
    );
  }

  #wait(db: DatabaseSync, ms: number): void {
    const now = this.#now();
    db.prepare("UPDATE gap SET starts_at = ?, ends_at = ?").run(now, now + ms);
  }

  /** Whether it is too soon for another text. */
  #isWaiting(db: DatabaseSync): boolean {
    const gap = db.prepare("SELECT starts_at, ends_at FROM gap").get();
    const [start, end] = [Number(gap?.starts_at), Number(gap?.ends_at)];
    const now = this.#now();
    // The clock was set back. Wait again, but not until the old time returns.
    if (now < start) this.#wait(db, end - start);
    return now < end;
  }

  #pause(db: DatabaseSync, id: string, reason: Paused): void {
    db.prepare(
      `UPDATE request SET paused = ? WHERE id = ? AND EXISTS (
         SELECT 1 FROM item WHERE request_id = request.id AND state = 'queued')`,
    ).run(reason, id);
  }

  #expire(db: DatabaseSync): void {
    const now = this.#now();
    db.prepare(
      `UPDATE item SET state = 'expired', text = NULL, settled_at = ?
       WHERE state = 'queued' AND request_id IN (
         SELECT id FROM request WHERE expires_at <= ?)`,
    ).run(now, now);
  }

  #change<T>(change: (db: DatabaseSync) => T): T {
    const db = this.#open();
    // Takes the write lock now, so that what is read can't change before use.
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = change(db);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  #open(): DatabaseSync {
    if (this.#db) return this.#db;
    try {
      mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 });
      // It holds texts, so create it before SQLite does, for this user only.
      closeSync(openSync(this.#path, "a", 0o600));
      chmodSync(this.#path, 0o600);
      const db = new DatabaseSync(this.#path, { timeout: 5000 });
      db.exec(SCHEMA);
      this.#db = db;
      return db;
    } catch {
      throw new LataError("Cannot open lata's outbox file.");
    }
  }
}
