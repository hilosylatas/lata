import { createHash, randomInt, randomUUID } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { LataError } from "../errors.ts";
import type { Sealed } from "./approval.ts";
import type { Target } from "./messages-app.ts";
import type { Outcome } from "./verify.ts";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** A text that waits longer than this is no longer worth sending. */
const EXPIRES_MS = DAY_MS;
/** How long results are kept, and a request_id is remembered. */
const KEEP_MS = 30 * DAY_MS;
/** How long after that the app can still find out what became of a text. */
const FOLLOW_MS = 7 * DAY_MS;
/** The process sending a text checks in far more often than this. */
const STALE_MS = 60_000;

/** How long an answer to the user's reply is worth sending. */
const ANSWER_MS = HOUR_MS;
/** How long after asking a reply gets an answer, even if nothing is waiting. */
const REPLY_MS = 2 * DAY_MS;

/** Sending a notification takes far less, so its process has stopped. */
const STALE_PUSH_MS = 60_000;

/** More could be a way to pester the user. The rest wait on the Mac. */
const NOTICES_PER_HOUR = 5;

// An item of kind "notice" is a text to the user, about a request that needs
// approval, and "answer" one about the user's reply. `replacement` lists requests that took the place of one the user may
// have been texted about. `audience` has who was in a group when it was added.
// `push` is a notification to the user's phone about a request, and its `phone`
// the passkey it was for. What it held is deleted once the request isn't waiting.
// `allowance` has how many more texts the user is told that approving a request
// allows. Only the last one that did has `approved_at`. `uncounted` lists
// requests that no longer count toward the hourly limit since then.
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
  CREATE TABLE IF NOT EXISTS approval (
    request_id TEXT PRIMARY KEY REFERENCES request (id) ON DELETE CASCADE,
    notice_id TEXT NOT NULL REFERENCES request (id) ON DELETE CASCADE,
    code TEXT NOT NULL UNIQUE, sealed_id TEXT NOT NULL UNIQUE,
    sealed BLOB NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS replacement (
    request_id TEXT PRIMARY KEY REFERENCES request (id) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS audience (
    item_id INTEGER PRIMARY KEY REFERENCES item (id) ON DELETE CASCADE,
    members TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS push (
    request_id TEXT PRIMARY KEY REFERENCES request (id) ON DELETE CASCADE,
    sealed_id TEXT NOT NULL UNIQUE, sealed BLOB, cancel_proof TEXT,
    result_key TEXT, phone TEXT NOT NULL, state TEXT NOT NULL,
    asked_at INTEGER NOT NULL, stamp INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS allowance (
    request_id TEXT PRIMARY KEY REFERENCES request (id) ON DELETE CASCADE,
    texts INTEGER NOT NULL, approved_at INTEGER) STRICT;
  CREATE TABLE IF NOT EXISTS uncounted (
    request_id TEXT PRIMARY KEY REFERENCES request (id) ON DELETE CASCADE
  ) STRICT;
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
  Outcome | "queued" | "sending" | "cancelled" | "expired" | "group_changed";

/** What became of a notification. "gone" is a phone that gets no more. */
export type PushState = "sending" | "sent" | "failed" | "gone" | "unconfirmed";

export interface Item {
  id: number;
  requestId: string;
  target: Target;
  /** Who was in the group when this was added. Null if that isn't known. */
  members: string[] | null;
  /** It is from lata to the user, about an approval. */
  isNotice: boolean;
  /** Null once the text is no longer needed. */
  text: string | null;
  state: ItemState;
  service: string | null;
  /** The message it became. */
  guid: string | null;
  /** The last message before it was sent. Null if it never got that far. */
  baseline: number | null;
}

/** A text that the app follows. */
export interface FollowedText extends Pick<Item, "guid" | "state"> {
  /**
   * Set if the process sending it hasn't checked in for a while. If that has
   * stopped, this is the state it is really in. After the Mac was asleep, it may
   * only not have had the time yet.
   */
  stale: { id: number; touchedAt: number; state: ItemState } | null;
}

export interface Request {
  id: string;
  waiting: Waiting | null;
  /** How many more texts approving it allows. Null if only its own. */
  alsoAllows: number | null;
  paused: Paused | null;
  createdAt: number;
  expiresAt: number;
  /** The text that asks the user to approve it, if there is one. */
  notice: { state: ItemState; problem: Paused | null } | null;
  /** The notification that asks the same, if there is one. */
  push: { state: PushState; phone: string } | null;
  items: Item[];
}

/** Something that the user can approve or cancel by replying to a text. */
export interface OpenApproval {
  requestId: string;
  code: string;
  /** The text that asked. Null if it hasn't been found in Messages. */
  noticeGuid: string | null;
  /** Whether that text is still being sent. */
  isSending: boolean;
  /** The last message before that text. */
  baseline: number;
  askedAt: number;
}

/** The last text that asked for approval, whatever became of it. */
export type Asked = Pick<
  OpenApproval,
  "noticeGuid" | "isSending" | "baseline" | "askedAt"
>;

/** What to tell the user about a reply, and where. */
export interface Answer {
  /** The user's message. Each gets only one answer. */
  guid: string;
  handle: string;
  text: (count: number) => string;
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
    members: row.members ? JSON.parse(row.members as string) : null,
    isNotice: row.kind === "notice" || row.kind === "answer",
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
   * Then approving it also starts a new count.
   * Only one can wait for approval at a time. `replaces` cancels that one, and
   * must name it, so that nothing is discarded that the caller doesn't know of.
   */
  add(options: {
    key: string;
    items: { target: Target; text: string; members?: string[] | null }[];
    isFree: boolean;
    freePerHour: number;
    replaces?: string | undefined;
  }): { id: string; isNew: boolean } {
    const { key, items, isFree, freePerHour, replaces } = options;
    const content = items.map(({ target, text }) => [
      target.kind,
      idOf(target),
      text,
    ]);
    const fingerprint = createHash("sha256")
      .update(JSON.stringify(content))
      .digest("hex");
    return this.#change((db) => {
      this.#expire(db);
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
             AND r.id NOT IN (SELECT request_id FROM uncounted)
             AND kind NOT IN ('notice', 'answer') AND state NOT IN ('cancelled', 'expired', 'group_changed')`,
        )
        .get(now - HOUR_MS);
      // Clients can have different limits. None may send more than the user was
      // told when they last allowed more.
      const allowed = db
        .prepare("SELECT texts FROM allowance WHERE approved_at > ?")
        .get(now - HOUR_MS);
      const limit = Math.min(
        freePerHour,
        Number(allowed?.texts ?? freePerHour),
      );
      const isOver = Number(recent?.n) + items.length > limit;
      const waiting = !isFree ? "approval" : isOver ? "hourly_limit" : null;
      // If this throws, nothing is saved and nothing is cancelled.
      const isReplacement =
        replaces !== undefined && this.#discard(db, replaces);
      if (waiting) this.#checkNoneWaiting(db);
      const id = randomUUID();
      db.prepare(
        `INSERT INTO request (id, key, fingerprint, waiting, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(id, key, fingerprint, waiting, now, now + EXPIRES_MS);
      const insert = db.prepare(
        "INSERT INTO item (request_id, kind, target, text) VALUES (?, ?, ?, ?)",
      );
      const remember = db.prepare("INSERT INTO audience VALUES (?, ?)");
      for (const { target, text, members } of items) {
        const item = insert.run(id, target.kind, idOf(target), text);
        if (members)
          remember.run(item.lastInsertRowid, JSON.stringify(members));
      }
      if (isReplacement) {
        db.prepare("INSERT INTO replacement VALUES (?)").run(id);
      }
      if (waiting === "hourly_limit") {
        db.prepare("INSERT INTO allowance VALUES (?, ?, NULL)").run(
          id,
          freePerHour,
        );
      }
      return { id, isNew: true };
    });
  }

  /** What is waiting for approval, oldest first. */
  #waiting(db: DatabaseSync): Row[] {
    return db
      .prepare(
        `SELECT r.id, r.created_at, count(*) AS texts
         FROM request r JOIN item i ON i.request_id = r.id
         WHERE r.waiting IS NOT NULL AND i.state = 'queued'
         GROUP BY r.id ORDER BY r.created_at`,
      )
      .all() as Row[];
  }

  #checkNoneWaiting(db: DatabaseSync): void {
    const [other] = this.#waiting(db);
    if (!other) return;
    const since = new Date(Number(other.created_at)).toISOString();
    throw new LataError(
      `Not saved, because another send is waiting for the user's approval, and only one can at a time: send_id ${other.id}, ${other.texts} text(s), waiting since ${since}. Ask the user whether to deal with that one first, or discard it and go ahead with this one. Only if they choose to discard it, call again with replaces set to that send_id.`,
    );
  }

  /**
   * Cancels a request to make way for another. Returns whether the user may
   * have been texted about it, or about one that it replaced.
   */
  #discard(db: DatabaseSync, id: string): boolean {
    if (!this.#waiting(db).some((other) => other.id === id)) {
      throw new LataError(
        "Nothing was sent or cancelled, because the send in replaces isn't waiting for approval any more. The user may have approved it. Check it with get_send_status, then call again without replaces.",
      );
    }
    const wasAsked = db
      .prepare(
        `SELECT 1 FROM approval WHERE request_id = ?
         UNION SELECT 1 FROM push WHERE request_id = ?
         UNION SELECT 1 FROM replacement WHERE request_id = ?`,
      )
      .get(id, id, id);
    this.#cancel(db, id);
    return wasAsked !== undefined;
  }

  get(id: string): Request {
    const db = this.#open();
    this.#expire(db);
    const row = db.prepare("SELECT * FROM request WHERE id = ?").get(id);
    if (!row) throw new LataError("No send has that send_id.");
    const notice = db
      .prepare(
        `SELECT i.state, r.paused FROM approval a
         JOIN item i ON i.request_id = a.notice_id
         JOIN request r ON r.id = a.notice_id
         WHERE a.request_id = ?`,
      )
      .get(id);
    const push = db
      .prepare("SELECT state, phone, asked_at FROM push WHERE request_id = ?")
      .get(id);
    const items = db
      .prepare(
        `SELECT i.*, a.members FROM item i
         LEFT JOIN audience a ON a.item_id = i.id
         WHERE request_id = ? ORDER BY i.id`,
      )
      .all(id) as Row[];
    const allowance = db
      .prepare("SELECT texts FROM allowance WHERE request_id = ?")
      .get(id);
    const canApprove =
      row.waiting !== null && items.some(({ state }) => state === "queued");
    return {
      id,
      waiting: row.waiting as Waiting | null,
      alsoAllows: canApprove && allowance ? Number(allowance.texts) : null,
      paused: row.paused as Paused | null,
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
      notice: notice
        ? {
            state: notice.state as ItemState,
            problem: notice.paused as Paused | null,
          }
        : null,
      push: push
        ? { state: this.#pushState(push), phone: push.phone as string }
        : null,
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
           SELECT request_id FROM item WHERE state IN ('queued', 'sending')
           AND kind NOT IN ('notice', 'answer'))
         ORDER BY created_at`,
      )
      .all()
      .map(({ id }) => this.get(id as string));
  }

  approve(id: string, answer?: Answer): void {
    this.#change((db) => {
      this.#expire(db);
      // The Mac and lata's text both say what else this allows.
      const count = this.#approve(db, id, true);
      if (count === null) {
        throw new LataError(
          "Nothing with that send_id is waiting for approval.",
        );
      }
      if (answer) this.#answer(db, answer, count);
    });
  }

  /**
   * Returns how many texts, or null if it wasn't waiting for approval. It allows
   * more only if the user was told so.
   */
  #approve(db: DatabaseSync, id: string, isTold: boolean): number | null {
    const { changes } = db
      .prepare(
        // Someone who approves it wants it sent, even if they paused it before.
        `UPDATE request SET waiting = NULL, paused = NULL, approved = 1,
           expires_at = ?
         WHERE id = ? AND waiting IS NOT NULL AND EXISTS (
           SELECT 1 FROM item WHERE request_id = request.id
           AND state = 'queued')`,
      )
      .run(this.#now() + EXPIRES_MS, id);
    if (changes === 0) return null;
    this.#closeApprovals(db);
    if (isTold) this.#allowMore(db, id);
    const queued = db
      .prepare(
        "SELECT count(*) AS n FROM item WHERE request_id = ? AND state = 'queued'",
      )
      .get(id);
    return Number(queued?.n);
  }

  /**
   * Starts a new count for the hourly limit, if this waited for that. It marks
   * what was sent until now, instead of comparing times, so that setting the
   * clock back can't lift the limit.
   */
  #allowMore(db: DatabaseSync, id: string): void {
    const now = this.#now();
    const allowance = db
      .prepare("SELECT 1 FROM allowance WHERE request_id = ?")
      .get(id);
    if (!allowance) return;
    // Only this one, or an older one dated in the future could still apply.
    db.prepare(
      "UPDATE allowance SET approved_at = iif(request_id = ?, ?, NULL)",
    ).run(id, now);
    db.prepare(
      `INSERT OR IGNORE INTO uncounted SELECT id FROM request
       WHERE waiting IS NULL AND approved = 0 AND created_at > ?`,
    ).run(now - HOUR_MS);
  }

  /**
   * Makes earlier texts count again, if this is what allowed more, or for all.
   * `approved_at` stays, because it also limits clients with a higher limit, and
   * an agent can cancel. Taking an approval back must not allow anything.
   */
  #allowNoMore(db: DatabaseSync, id: string | null): void {
    db.prepare(
      `DELETE FROM uncounted WHERE EXISTS (
         SELECT 1 FROM allowance WHERE approved_at IS NOT NULL
           AND request_id = coalesce(?, request_id))`,
    ).run(id);
  }

  /** How often the user was asked in the last hour, by text or notification. */
  #recentlyAsked(db: DatabaseSync): number {
    const since = this.#now() - HOUR_MS;
    // One that failed never reached the user, so it doesn't count.
    const recent = db
      .prepare(
        `SELECT (SELECT count(*) FROM item JOIN request r ON r.id = request_id
             WHERE kind = 'notice' AND state <> 'failed' AND r.created_at > ?)
           + (SELECT count(*) FROM push
             WHERE state NOT IN ('failed', 'gone') AND asked_at > ?) AS n`,
      )
      .get(since, since);
    return Number(recent?.n);
  }

  #pushState({ state, asked_at }: Row): PushState {
    const isStale = Number(asked_at) < this.#now() - STALE_PUSH_MS;
    // It may have gone out, but a second one takes its place on the phone.
    return state === "sending" && isStale ? "failed" : (state as PushState);
  }

  /**
   * Saves a notification that asks the user to approve a request, for the
   * caller to send. Returns null if this phone was already asked, or nothing is
   * waiting, and "too_often" if there have been too many. `at` is always later
   * than the one before, even if the clock was set back.
   */
  startPush(
    id: string,
    phone: string,
    write: () => { sealed: Sealed; cancelProof: string; resultKey: string },
  ): { sealed: Sealed; at: number } | "too_often" | null {
    return this.#change((db) => {
      this.#expire(db);
      if (!this.#waiting(db).some((request) => request.id === id)) return null;
      const last = db
        .prepare("SELECT state, phone, asked_at FROM push WHERE request_id = ?")
        .get(id);
      if (last && last.phone === phone) {
        const state = this.#pushState(last);
        if (state !== "failed" && state !== "gone") return null;
      }
      if (this.#recentlyAsked(db) >= NOTICES_PER_HOUR) return "too_often";
      const { sealed, cancelProof, resultKey } = write();
      const latest = db.prepare("SELECT max(stamp) AS stamp FROM push").get();
      const at = Math.max(this.#now(), Number(latest?.stamp ?? 0) + 1);
      db.prepare(
        `INSERT OR REPLACE INTO push
           (request_id, sealed_id, sealed, cancel_proof, result_key, phone,
            state, asked_at, stamp)
         VALUES (?, ?, ?, ?, ?, ?, 'sending', ?, ?)`,
      ).run(
        id,
        sealed.id,
        sealed.sealed,
        cancelProof,
        resultKey,
        phone,
        this.#now(),
        at,
      );
      return { sealed, at };
    });
  }

  finishPush(sealedId: string, state: Exclude<PushState, "sending">): void {
    this.#change((db) =>
      db
        .prepare("UPDATE push SET state = ? WHERE sealed_id = ?")
        .run(state, sealedId),
    );
  }

  /** An open request that the user was sent a notification about. */
  pushed(sealedId: string): {
    cancelProof: string;
    resultKey: string;
    phone: string;
    /** How many more texts approving it allows. Null if only its own. */
    alsoAllows: number | null;
  } | null {
    const row = this.#open()
      .prepare(
        `SELECT cancel_proof, result_key, phone, a.texts FROM push
         JOIN request r ON r.id = push.request_id
         LEFT JOIN allowance a ON a.request_id = r.id
         WHERE sealed_id = ? AND sealed IS NOT NULL AND r.expires_at > ?`,
      )
      .get(sealedId, this.#now());
    if (!row) return null;
    return {
      cancelProof: row.cancel_proof as string,
      resultKey: row.result_key as string,
      phone: row.phone as string,
      alsoAllows: row.texts === null ? null : Number(row.texts),
    };
  }

  /**
   * The texts of an approved request, for the phone that was asked. Null before
   * it is approved, and long after. It only reads, like `sealed`.
   */
  followed(sealedId: string): {
    resultKey: string;
    phone: string;
    isPaused: boolean;
    texts: FollowedText[];
  } | null {
    const db = this.#open();
    const row = db
      .prepare(
        `SELECT result_key, phone, request_id, paused, r.expires_at
         FROM push JOIN request r ON r.id = request_id
         WHERE sealed_id = ? AND result_key IS NOT NULL
           AND r.approved = 1 AND r.expires_at > ?`,
      )
      .get(sealedId, this.#now() - FOLLOW_MS);
    if (!row) return null;
    const isExpired = Number(row.expires_at) <= this.#now();
    const texts = db
      .prepare(
        "SELECT id, guid, state, baseline, touched_at FROM item WHERE request_id = ?",
      )
      .all(row.request_id as string)
      .map((item) => {
        // Only a lata that sends corrects these, and none may be running. This
        // is what `recover` and `#expire` would do.
        const current = (state: ItemState) =>
          state === "queued" && isExpired ? "expired" : state;
        const state = item.state as ItemState;
        const touchedAt = Number(item.touched_at);
        const isStale =
          state === "sending" && touchedAt < this.#now() - STALE_MS;
        return {
          guid: item.guid as string | null,
          state: current(state),
          stale: isStale
            ? {
                id: Number(item.id),
                touchedAt,
                state: current(
                  item.baseline === null ? "queued" : "unconfirmed",
                ),
              }
            : null,
        };
      });
    return {
      resultKey: row.result_key as string,
      phone: row.phone as string,
      isPaused: row.paused !== null,
      texts,
    };
  }

  /**
   * Does what the user chose in the app. The caller must have checked that it
   * was the user, and whether the app told them what else approving allows.
   * Returns how many texts, or null if it isn't waiting any more.
   */
  answerPush(
    sealedId: string,
    action: "approve" | "cancel",
    isTold = false,
  ): number | null {
    return this.#change((db) => {
      this.#expire(db);
      const row = db
        .prepare(
          "SELECT request_id FROM push WHERE sealed_id = ? AND sealed IS NOT NULL",
        )
        .get(sealedId);
      if (!row) return null;
      const id = row.request_id as string;
      return action === "approve"
        ? this.#approve(db, id, isTold)
        : this.#cancel(db, id);
    });
  }

  /**
   * Adds a text that asks the user to approve a request, unless one did or is
   * about to. After one that certainly didn't go out, it can ask again. `write`
   * gets the code for the reply. Returns false if there have been too many.
   */
  ask(
    id: string,
    handle: string,
    write: (
      code: string,
      isReplacement: boolean,
    ) => { text: string; sealed: Sealed },
  ): boolean {
    return this.#change((db) => {
      this.#expire(db);
      const now = this.#now();
      const request = db
        .prepare(
          `SELECT expires_at FROM request WHERE id = ? AND waiting IS NOT NULL
           AND EXISTS (SELECT 1 FROM item WHERE request_id = request.id
             AND state = 'queued')`,
        )
        .get(id);
      if (!request) return false;
      const last = db
        .prepare(
          `SELECT i.state FROM approval a
           JOIN item i ON i.request_id = a.notice_id WHERE a.request_id = ?`,
        )
        .get(id);
      if (last && last.state !== "failed") return true;
      if (this.#recentlyAsked(db) >= NOTICES_PER_HOUR) return false;
      db.prepare("DELETE FROM approval WHERE request_id = ?").run(id);

      const isUsed = db.prepare("SELECT 1 FROM approval WHERE code = ?");
      let code: string;
      do code = String(randomInt(1_000_000)).padStart(6, "0");
      while (isUsed.get(code));
      const isReplacement =
        db.prepare("SELECT 1 FROM replacement WHERE request_id = ?").get(id) !==
        undefined;
      const { text, sealed } = write(code, isReplacement);
      const noticeId = randomUUID();
      db.prepare(
        `INSERT INTO request (id, key, fingerprint, created_at, expires_at)
         VALUES (?, ?, '', ?, ?)`,
      ).run(noticeId, `notice:${randomUUID()}`, now, request.expires_at ?? now);
      db.prepare(
        "INSERT INTO item (request_id, kind, target, text) VALUES (?, 'notice', ?, ?)",
      ).run(noticeId, handle, text);
      db.prepare(
        `INSERT INTO approval (request_id, notice_id, code, sealed_id, sealed)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(id, noticeId, code, sealed.id, sealed.sealed);
      return true;
    });
  }

  /** What the user has been asked by text and hasn't answered. */
  approvals(): OpenApproval[] {
    const db = this.#open();
    this.#expire(db);
    return db
      .prepare(
        `SELECT a.request_id, a.code, i.guid, i.state, i.baseline, r.created_at
         FROM approval a JOIN item i ON i.request_id = a.notice_id
         JOIN request r ON r.id = a.notice_id
         WHERE i.baseline IS NOT NULL AND i.state <> 'failed'`,
      )
      .all()
      .map((row) => ({
        requestId: row.request_id as string,
        code: row.code as string,
        noticeGuid: row.guid as string | null,
        isSending: row.state === "sending",
        baseline: Number(row.baseline),
        askedAt: Number(row.created_at),
      }));
  }

  /**
   * The encrypted content of an open approval. Strangers can cause this, so it
   * only reads, and never makes a lata that is sending wait. What was sent to a
   * phone is only for that phone, while it is still the paired one.
   */
  sealed(
    sealedId: string,
    pairedPhone: () => string | null = () => null,
  ): Uint8Array | null {
    const row = this.#open()
      .prepare(
        `SELECT sealed, phone FROM (
           SELECT request_id, sealed_id, sealed, NULL AS phone FROM approval
           UNION ALL SELECT request_id, sealed_id, sealed, phone FROM push)
         JOIN request r ON r.id = request_id
         WHERE sealed_id = ? AND r.expires_at > ?`,
      )
      .get(sealedId, this.#now());
    if (!row?.sealed) return null;
    if (row.phone !== null && row.phone !== pairedPhone()) return null;
    return row.sealed as Uint8Array;
  }

  /** What is being sent for agents. chat.db may have it before lata knows. */
  textsBeingSent(): string[] {
    return this.#open()
      .prepare(
        `SELECT text FROM item WHERE state = 'sending' AND text IS NOT NULL
         AND kind NOT IN ('notice', 'answer')`,
      )
      .all()
      .map(({ text }) => text as string);
  }

  /** Cancels a request, unless it was approved in the meantime. */
  decline(id: string, answer?: Answer): void {
    this.#change((db) => {
      const waiting = db
        .prepare("SELECT 1 FROM request WHERE id = ? AND waiting IS NOT NULL")
        .get(id);
      if (!waiting) return;
      const count = this.#cancel(db, id);
      if (answer) this.#answer(db, answer, count);
    });
  }

  /** The last text that asked for approval, if it was recent. */
  lastAsked(): Asked | null {
    const row = this.#open()
      .prepare(
        `SELECT i.guid, i.state, i.baseline, r.created_at
         FROM item i JOIN request r ON r.id = i.request_id
         WHERE i.kind = 'notice' AND i.baseline IS NOT NULL
           AND i.state <> 'failed' AND r.created_at > ?
         ORDER BY i.id DESC LIMIT 1`,
      )
      .get(this.#now() - REPLY_MS);
    if (!row) return null;
    return {
      noticeGuid: row.guid as string | null,
      isSending: row.state === "sending",
      baseline: Number(row.baseline),
      askedAt: Number(row.created_at),
    };
  }

  /** Answers a reply that changed nothing. `text` gets how many texts wait. */
  answer(answer: Answer): void {
    this.#change((db) => {
      const [waiting] = this.#waiting(db);
      this.#answer(db, answer, Number(waiting?.texts ?? 0));
    });
  }

  isAnswered(guid: string): boolean {
    const row = this.#open()
      .prepare("SELECT 1 FROM request WHERE key = ?")
      .get(`answer:${guid}`);
    return row !== undefined;
  }

  /** The key makes sure that two processes don't both answer. */
  #answer(db: DatabaseSync, answer: Answer, count: number): void {
    const now = this.#now();
    const id = randomUUID();
    const { changes } = db
      .prepare(
        `INSERT OR IGNORE INTO request
           (id, key, fingerprint, created_at, expires_at)
         VALUES (?, ?, '', ?, ?)`,
      )
      .run(id, `answer:${answer.guid}`, now, now + ANSWER_MS);
    if (changes === 0) return;
    db.prepare(
      "INSERT INTO item (request_id, kind, target, text) VALUES (?, 'answer', ?, ?)",
    ).run(id, answer.handle, answer.text(count));
  }

  /**
   * Cancels what hasn't been handed to Messages, in one request or in all. If
   * approving it allowed more texts, that ends too.
   * Returns how many texts.
   */
  cancel(id: string | null): number {
    return this.#change((db) => this.#cancel(db, id));
  }

  #cancel(db: DatabaseSync, id: string | null): number {
    // A text being sent can't be stopped, but this stops its fallback.
    db.prepare(
      "UPDATE request SET paused = 'by_user' WHERE id = coalesce(?, id)",
    ).run(id);
    const { changes } = db
      .prepare(
        `UPDATE item SET state = 'cancelled', text = NULL, settled_at = ?
         WHERE request_id = coalesce(?, request_id) AND state = 'queued'
           AND kind NOT IN ('notice', 'answer')`,
      )
      .run(this.#now(), id);
    this.#closeApprovals(db);
    this.#allowNoMore(db, id);
    return Number(changes);
  }

  /** Forgets approvals that are no longer needed, and texts about them. */
  #closeApprovals(db: DatabaseSync): void {
    db.exec(
      `DELETE FROM approval WHERE NOT EXISTS (
         SELECT 1 FROM request r JOIN item i ON i.request_id = r.id
         WHERE r.id = approval.request_id AND r.waiting IS NOT NULL
           AND i.state = 'queued')`,
    );
    // The rest of the row still counts toward the hourly limit.
    db.exec(
      `UPDATE push SET sealed = NULL, cancel_proof = NULL
       WHERE sealed IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM request r JOIN item i ON i.request_id = r.id
         WHERE r.id = push.request_id AND r.waiting IS NOT NULL
           AND i.state = 'queued')`,
    );
    // The app can follow what was approved, even if the user looks days later.
    db.prepare(
      `UPDATE push SET result_key = NULL
       WHERE result_key IS NOT NULL AND sealed IS NULL AND NOT EXISTS (
         SELECT 1 FROM request r WHERE r.id = push.request_id
           AND r.approved = 1 AND r.expires_at > ?)`,
    ).run(this.#now() - FOLLOW_MS);
    db.prepare(
      `UPDATE item SET state = 'cancelled', text = NULL, settled_at = ?
       WHERE kind = 'notice' AND state = 'queued'
         AND request_id NOT IN (SELECT notice_id FROM approval)`,
    ).run(this.#now());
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
          `SELECT i.*, a.members FROM item i
           JOIN request r ON r.id = i.request_id
           LEFT JOIN audience a ON a.item_id = i.id
           WHERE i.state = 'queued' AND r.waiting IS NULL AND r.paused IS NULL
             AND (SELECT count(*) FROM item WHERE request_id = r.id
                  AND state = 'sending') < ?
             -- Otherwise one message could count as the result of both.
             AND NOT EXISTS (
               SELECT 1 FROM item same WHERE same.state = 'sending'
               AND same.kind = i.kind AND same.target = i.target
               AND same.text = i.text)
           ORDER BY i.kind <> 'answer',
             (SELECT count(*) FROM item WHERE request_id = r.id) > 1,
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

  /**
   * Gives up on a text that certainly wasn't sent. A reason says why the user
   * couldn't be asked by text. Such a text never waits for the problem to be
   * fixed, because nobody would see that it was stuck.
   */
  drop(
    item: Item,
    owner: string,
    state: "failed" | "group_changed",
    reason: Paused | null = null,
  ): void {
    this.#change((db) => {
      const { changes } = db
        .prepare(
          `UPDATE item SET state = ?, text = NULL, settled_at = ?
           WHERE id = ? AND owner = ? AND state = 'sending'`,
        )
        .run(state, this.#now(), item.id, owner);
      if (changes === 0 || reason === null) return;
      db.prepare("UPDATE request SET paused = ? WHERE id = ?").run(
        reason,
        item.requestId,
      );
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
  correct(item: Item, outcome: ItemState): void {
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
    this.#closeApprovals(db);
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
