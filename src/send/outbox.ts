import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { appleTimeToIso, msToAppleTime } from "../decode/timestamp.ts";
import { LataError } from "../errors.ts";
import type { AnswerableSince } from "./answered.ts";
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
/** The same for the process whose job it is to send. */
const SENDER_STALE_MS = 15_000;
const SENDER_TOUCH_MS = 5000;

/** Sending a notification takes far less, so its process has stopped. */
const STALE_PUSH_MS = 60_000;

/** More could be a way to pester the user. The rest wait on the Mac. */
const PUSHES_PER_HOUR = 5;

// An item's kind is that of its target. `audience` has who was in a group when
// it was added. `push` is a notification to the user's phone about a request, and
// its `phone` the passkey it was for. What it held is deleted once the request
// isn't waiting. `allowance` has how many more texts the user is told that
// approving a request allows. Only the last one that did has `approved_at`.
// `uncounted` lists requests that no longer count toward the hourly limit since
// then. `remote` lists requests that came through hilo. `reply` has the message
// that a request answers, and the time since when nobody else may have answered.
// `sender` is the process that sends, for all that share the outbox.
// `cancelled` lists requests that must not send anything more, even a text that
// comes back. `offer` lists requests where the user can allow the recipient from
// now on, on their phone. `asked_sender` lists the senders that the user's phone
// was asked to allow, with the notification for each. An older outbox can also
// have `approval` and `replacement`, which nothing uses any more.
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
  CREATE TABLE IF NOT EXISTS offer (
    request_id TEXT PRIMARY KEY REFERENCES request (id) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS uncounted (
    request_id TEXT PRIMARY KEY REFERENCES request (id) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS remote (
    request_id TEXT PRIMARY KEY REFERENCES request (id) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS remote_access (
    request_id TEXT PRIMARY KEY REFERENCES request (id) ON DELETE CASCADE,
    access TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS reply (
    request_id TEXT PRIMARY KEY REFERENCES request (id) ON DELETE CASCADE,
    message TEXT NOT NULL, message_row INTEGER, since TEXT NOT NULL,
    handles TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS cancelled (
    request_id TEXT PRIMARY KEY REFERENCES request (id) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS asked_sender (
    sealed_id TEXT PRIMARY KEY, sender TEXT NOT NULL, answer TEXT NOT NULL,
    sealed BLOB, cancel_proof TEXT, result_key TEXT, phone TEXT NOT NULL,
    state TEXT NOT NULL, asked_at INTEGER NOT NULL, stamp INTEGER NOT NULL,
    is_remote INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    answered_at INTEGER) STRICT;
  CREATE TABLE IF NOT EXISTS asked_access (
    sealed_id TEXT PRIMARY KEY REFERENCES asked_sender (sealed_id)
      ON DELETE CASCADE,
    access TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS sender (
    id INTEGER PRIMARY KEY CHECK (id = 1), owner TEXT NOT NULL,
    is_main INTEGER NOT NULL, touched_at INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS gap (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL) STRICT;
  INSERT OR IGNORE INTO gap VALUES (1, 0, 0);`;

export const NO_SUCH_SEND = "No send has that send_id.";
export const CANNOT_REPLY =
  "Not sent. A reply is only for a chat where someone the user knows wrote recently and nobody has answered since. If the user wants this sent anyway, use send_message, which asks them first.";

/**
 * For a remote agent, when something from the Mac is in the way. The same for
 * all of it, so that it doesn't tell what that is.
 */
const CANNOT_ASK =
  "The user was not asked, because lata can't ask them about this now. Try again later.";

/** Why a request needs the user's approval. */
export type Waiting = "approval" | "hourly_limit";
/** Why a request has stopped. */
export type Paused =
  "by_user" | "repeated_failures" | "not_permitted" | "messages_unreadable";
/** States of a text that certainly didn't go out, and never will. */
const UNSENT = "('cancelled', 'expired', 'group_changed', 'already_answered')";
export type ItemState =
  | Outcome
  | "queued"
  | "sending"
  | "cancelled"
  | "expired"
  | "group_changed"
  | "already_answered";

/** What became of a notification. "gone" is a phone that gets no more. */
export type PushState = "sending" | "sent" | "failed" | "gone" | "unconfirmed";

/** What the phone needs to show something, and lata to check the answer. */
interface Written {
  sealed: Sealed;
  cancelProof: string;
  resultKey: string;
}

/** Whether the user was asked on this phone about a sender. */
export type AskedSender =
  | { answer: "waiting"; push: PushState }
  /** Within the last day. */
  | { answer: "declined" };

export interface Item {
  id: number;
  requestId: string;
  target: Target;
  /** Who was in the group when this was added. Null if that isn't known. */
  members: string[] | null;
  /**
   * A reply isn't sent if someone has answered since this. Null for any other
   * text.
   */
  unansweredSince: AnswerableSince | null;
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
  /** The notification that asks the user to approve it, if there is one. */
  push: { state: PushState; phone: string } | null;
  items: Item[];
}

type Row = Record<string, SQLInputValue>;

function toTarget({ kind, target }: Row): Target {
  return kind === "group"
    ? { kind: "group", guid: target as string }
    : { kind: "person", handle: target as string };
}

function toItem(row: Row): Item {
  return {
    id: Number(row.id),
    requestId: row.request_id as string,
    target: toTarget(row),
    members: row.members ? JSON.parse(row.members as string) : null,
    unansweredSince: row.since
      ? {
          date: BigInt(row.since as string),
          rowId: row.message_row === null ? null : Number(row.message_row),
          handles: JSON.parse(row.handles as string),
        }
      : null,
    text: row.text as string | null,
    state: row.state as ItemState,
    service: row.service as string | null,
    guid: row.guid as string | null,
    baseline: row.baseline === null ? null : Number(row.baseline),
  };
}

const idOf = (target: Target) =>
  target.kind === "group" ? target.guid : target.handle;

type NewItem = { target: Target; text: string; members?: string[] | null };

/** Remote agents choose their keys, so those are kept apart from all others. */
const storedKey = (key: string, isRemote: boolean) =>
  isRemote ? `remote:${key}` : key;

/** The message that a reply is to. */
export interface Unanswered {
  guid: string;
  rowId: number;
  /** Nanoseconds since 2001-01-01 UTC. */
  date: bigint;
  /** Every number and email of who wrote it. Empty for a group. */
  handles: string[];
}

const CALL = "call:";
const hash = (content: unknown) =>
  createHash("sha256").update(JSON.stringify(content)).digest("hex");

/**
 * Recognizes a repeated call by what the agent sent, not by what that means now.
 * So a busy database, or a chat that has changed, can't get in the way.
 */
export const callFingerprint = (texts: { to: string; text: string }[]) =>
  CALL + hash(texts.map(({ to, text }) => [to, text]));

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

  /** The request already made with a key, or null. */
  find(key: string, fingerprint: string, isRemote: boolean): string | null {
    return this.#change((db) =>
      this.#find(db, storedKey(key, isRemote), fingerprint),
    );
  }

  #find(db: DatabaseSync, key: string, fingerprint: string): string | null {
    this.#expire(db);
    db.prepare(
      `DELETE FROM request WHERE created_at < ? AND NOT EXISTS (
         SELECT 1 FROM item WHERE request_id = request.id
         AND state IN ('queued', 'sending'))`,
    ).run(this.#now() - KEEP_MS);
    const row = db
      .prepare("SELECT id, fingerprint FROM request WHERE key = ?")
      .get(key);
    if (!row) return null;
    const known = row.fingerprint as string;
    // An earlier version saved something else, which can't be compared. Finding
    // the wrong request is safer than sending it again.
    const isComparable =
      known.startsWith(CALL) || !fingerprint.startsWith(CALL);
    if (isComparable && known !== fingerprint) {
      throw new LataError(
        "That request_id was already used for different texts. Use a new one.",
      );
    }
    return row.id as string;
  }

  /**
   * Adds a request, or finds the one already made with the same key. A request
   * that is free goes out without approval, unless there have been too many.
   * Then approving it also starts a new count.
   * Only one can wait for approval at a time. `replaces` cancels that one, and
   * must name it, so that nothing is discarded that the caller doesn't know of.
   * A remote request can't find, replace or learn about one from the Mac.
   * `answers` is the message that a reply is to. Each gets only one.
   * `fingerprint` is what a repeated call must match.
   * `check` throws if requests aren't allowed any more, and returns the ID of the
   * access that a remote one uses. It runs under the lock, so that once they
   * aren't allowed, cancelling finds everything that was added.
   */
  add(options: {
    key: string;
    fingerprint?: string;
    items: NewItem[];
    isFree: boolean;
    freePerHour: number;
    replaces?: string | undefined;
    isRemote?: boolean;
    answers?: Unanswered | null;
    check?: (() => string) | undefined;
  }): { id: string; isNew: boolean } {
    const { items, isFree, freePerHour, replaces, isRemote = false } = options;
    const { answers = null } = options;
    const key = storedKey(options.key, isRemote);
    const fingerprint =
      options.fingerprint ??
      hash(items.map(({ target, text }) => [target.kind, idOf(target), text]));
    return this.#change((db) => {
      const access = options.check?.() ?? "";
      this.#expire(db);
      const now = this.#now();
      const existing = this.#find(db, key, fingerprint);
      if (existing !== null) return { id: existing, isNew: false };
      const recent = db
        .prepare(
          // Also what hasn't gone out yet, however old. Otherwise a backlog
          // could go out all at once.
          `SELECT count(*) AS n FROM item JOIN request r ON r.id = request_id
           WHERE r.waiting IS NULL AND r.approved = 0
             AND r.id NOT IN (SELECT request_id FROM uncounted)
             AND (state IN ('queued', 'sending') OR touched_at > ?)
             AND state NOT IN ${UNSENT}`,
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
      if (replaces !== undefined) this.#discard(db, replaces, isRemote);
      if (waiting) {
        this.#checkNoneWaiting(db, isRemote);
        // Nothing is lost, because an agent can ask about the sender again.
        this.#closeSenders(db, "replaced");
      }
      // By now, one that this replaces is cancelled.
      const [first] = items;
      if (answers && first && this.#isAnswered(db, answers, first.target)) {
        throw new LataError(CANNOT_REPLY);
      }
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
      if (isRemote) {
        db.prepare("INSERT INTO remote VALUES (?)").run(id);
        db.prepare("INSERT INTO remote_access VALUES (?, ?)").run(id, access);
      }
      if (answers) {
        db.prepare("INSERT INTO reply VALUES (?, ?, ?, ?, ?)").run(
          id,
          answers.guid,
          answers.rowId,
          String(answers.date),
          JSON.stringify(answers.handles),
        );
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

  /**
   * Whether an answer to a message is on its way, or may have gone out without
   * showing in Messages. A text that waits for approval doesn't count: that
   * would tell a remote agent about one from the Mac.
   */
  #isAnswered(
    db: DatabaseSync,
    { guid, date, handles }: Unanswered,
    target: Target,
  ): boolean {
    const row = db
      .prepare(
        `SELECT 1 FROM reply p JOIN request r ON r.id = p.request_id
         JOIN item i ON i.request_id = r.id
         WHERE p.message = ? AND i.state <> 'failed'
           AND i.state NOT IN ${UNSENT}
           AND NOT (i.state = 'queued' AND r.waiting IS NOT NULL)
         UNION
         SELECT 1 FROM item i JOIN request r ON r.id = i.request_id
         WHERE i.kind = ?
           AND i.target IN (SELECT value FROM json_each(?)) AND (
           (i.state IN ('queued', 'sending') AND r.waiting IS NULL)
           OR (i.state = 'unconfirmed' AND i.settled_at >= ?))`,
      )
      .get(
        guid,
        target.kind,
        JSON.stringify([idOf(target), ...handles]),
        Date.parse(appleTimeToIso(date) ?? "") || 0,
      );
    return row !== undefined;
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

  #checkNoneWaiting(db: DatabaseSync, isRemote: boolean): void {
    const [other] = this.#waiting(db);
    if (!other) return;
    if (isRemote && !this.#isRemote(db, other.id as string)) {
      throw new LataError(
        "Not saved, because something else is waiting for the user's approval, and only one can at a time. Try again later with the same request_id.",
      );
    }
    const since = new Date(Number(other.created_at)).toISOString();
    throw new LataError(
      `Not saved, because another send is waiting for the user's approval, and only one can at a time: send_id ${other.id}, ${other.texts} text(s), waiting since ${since}. Ask the user whether to deal with that one first, or discard it and go ahead with this one. Only if they choose to discard it, call again with replaces set to that send_id.`,
    );
  }

  /** Cancels a request to make way for another. */
  #discard(db: DatabaseSync, id: string, isRemote: boolean): void {
    const isWaiting = this.#waiting(db).some((other) => other.id === id);
    if (!isWaiting || (isRemote && !this.#isRemote(db, id))) {
      throw new LataError(
        "Nothing was sent or cancelled, because the send in replaces isn't waiting for approval any more. The user may have approved it. Check it with get_send_status, then call again without replaces.",
      );
    }
    this.#cancel(db, id);
  }

  /** Whether a request came through hilo. */
  isRemote(id: string): boolean {
    return this.#isRemote(this.#open(), id);
  }

  #isRemote(db: DatabaseSync, id: string): boolean {
    const row = db.prepare("SELECT 1 FROM remote WHERE request_id = ?").get(id);
    return row !== undefined;
  }

  get(id: string): Request {
    const db = this.#open();
    this.#expire(db);
    const row = db.prepare("SELECT * FROM request WHERE id = ?").get(id);
    if (!row) throw new LataError(NO_SUCH_SEND);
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
           SELECT request_id FROM item WHERE state IN ('queued', 'sending'))
         ORDER BY created_at`,
      )
      .all()
      .map(({ id }) => this.get(id as string));
  }

  approve(id: string): void {
    this.#change((db) => {
      this.#expire(db);
      // The Mac says what else this allows.
      if (this.#approve(db, id, true) === null) {
        throw new LataError(
          "Nothing with that send_id is waiting for approval.",
        );
      }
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
    // The user wants it sent, even if they have answered already.
    db.prepare(
      "UPDATE reply SET since = ?, message_row = NULL WHERE request_id = ?",
    ).run(String(msToAppleTime(this.#now())), id);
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
   * what was added until now, instead of comparing times, so that setting the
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
    db.exec(
      `INSERT OR IGNORE INTO uncounted SELECT id FROM request
       WHERE waiting IS NULL AND approved = 0`,
    );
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

  /** How many notifications have asked the user in the last hour. */
  #recentlyAsked(db: DatabaseSync): number {
    // One that failed never reached the user, so it doesn't count.
    const recent = db
      .prepare(
        `SELECT count(*) AS n FROM (
           SELECT state, asked_at FROM push
           UNION ALL SELECT state, asked_at FROM asked_sender)
         WHERE state NOT IN ('failed', 'gone') AND asked_at > ?`,
      )
      .get(this.#now() - HOUR_MS);
    return Number(recent?.n);
  }

  #pushState({ state, asked_at }: Row): PushState {
    const isStale = Number(asked_at) < this.#now() - STALE_PUSH_MS;
    // It may have gone out, but a second one takes its place on the phone.
    return state === "sending" && isStale ? "failed" : (state as PushState);
  }

  /** Always later than the one before, even if the clock was set back. */
  #nextStamp(db: DatabaseSync): number {
    const latest = db
      .prepare(
        `SELECT max(stamp) AS stamp FROM (
           SELECT stamp FROM push UNION ALL SELECT stamp FROM asked_sender)`,
      )
      .get();
    return Math.max(this.#now(), Number(latest?.stamp ?? 0) + 1);
  }

  /**
   * Saves a notification that asks the user to approve a request, for the
   * caller to send. Returns null if this phone was already asked, or nothing is
   * waiting, and "too_often" if there have been too many.
   */
  startPush(
    id: string,
    phone: string,
    write: () => Written & { offersAllow: boolean },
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
      if (this.#recentlyAsked(db) >= PUSHES_PER_HOUR) return "too_often";
      const { sealed, cancelProof, resultKey, offersAllow } = write();
      db.prepare("DELETE FROM offer WHERE request_id = ?").run(id);
      if (offersAllow) db.prepare("INSERT INTO offer VALUES (?)").run(id);
      const at = this.#nextStamp(db);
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

  /**
   * What the user was last asked about a sender, on this phone. Throws if a
   * remote agent may not know.
   */
  askedSender(
    sender: string,
    phone: string | null,
    isRemote: boolean,
  ): AskedSender | null {
    return this.#visibleSender(this.#open(), sender, phone, isRemote);
  }

  #visibleSender(
    db: DatabaseSync,
    sender: string,
    phone: string | null,
    isRemote: boolean,
  ): AskedSender | null {
    const found = this.#askedSender(db, sender, phone);
    if (found && isRemote && !found.isRemote) throw new LataError(CANNOT_ASK);
    return found?.asked ?? null;
  }

  #askedSender(
    db: DatabaseSync,
    sender: string,
    phone: string | null,
  ): { asked: AskedSender; isRemote: boolean } | null {
    const now = this.#now();
    const row = db
      .prepare(
        `SELECT * FROM asked_sender WHERE sender = ?
         ORDER BY stamp DESC LIMIT 1`,
      )
      .get(sender) as Row | undefined;
    const isRemote = row?.is_remote === 1;
    if (row?.answer === "declined") {
      const isRecent = Number(row.answered_at) > now - DAY_MS;
      return isRecent ? { asked: { answer: "declined" }, isRemote } : null;
    }
    const isWaiting =
      row?.answer === "waiting" &&
      row.phone === phone &&
      Number(row.expires_at) > now;
    if (!isWaiting) return null;
    // The user never saw one that failed, so it doesn't count as asked. One that
    // may have arrived can be sent again, but only once, or an agent that keeps
    // checking would use up the hourly limit.
    const push = this.#pushState(row);
    const isLost =
      push === "failed" ||
      push === "gone" ||
      (push === "unconfirmed" && !this.#wasSentAgain(db, sender, phone));
    return isLost ? null : { asked: { answer: "waiting", push }, isRemote };
  }

  #wasSentAgain(
    db: DatabaseSync,
    sender: string,
    phone: string | null,
  ): boolean {
    const row = db
      .prepare(
        `SELECT count(*) AS n FROM asked_sender
         WHERE sender = ? AND phone = ? AND state = 'unconfirmed'
           AND answer = 'waiting'
           AND expires_at > ?`,
      )
      .get(sender, phone, this.#now());
    return Number(row?.n) > 1;
  }

  /**
   * Saves a notification that asks the user to allow a sender, for the caller to
   * send. If they were asked already, it returns that instead, and "too_often"
   * if there have been too many. Only one thing can wait for the user at a time,
   * so this throws if something else does. A sender that `isKnown` accepts
   * doesn't count, because the user added them some other way. `check` is as for
   * `add`.
   */
  startSenderPush(
    {
      sender,
      phone,
      isRemote,
      isKnown,
      check,
    }: {
      sender: string;
      phone: string;
      isRemote: boolean;
      isKnown: (sender: string) => boolean;
      check?: (() => string) | undefined;
    },
    write: (expiresAt: number) => Written,
  ): { sealed: Sealed; at: number } | AskedSender | "too_often" {
    return this.#change((db) => {
      const access = check?.() ?? "";
      this.#expire(db);
      const asked = this.#visibleSender(db, sender, phone, isRemote);
      if (asked) return asked;
      this.#checkNothingElse(db, phone, isRemote, isKnown);
      if (this.#recentlyAsked(db) >= PUSHES_PER_HOUR) return "too_often";
      const now = this.#now();
      const expiresAt = now + EXPIRES_MS;
      const { sealed, cancelProof, resultKey } = write(expiresAt);
      const at = this.#nextStamp(db);
      db.prepare(
        `INSERT INTO asked_sender
           (sealed_id, sender, answer, sealed, cancel_proof, result_key, phone,
            state, asked_at, stamp, is_remote, expires_at)
         VALUES (?, ?, 'waiting', ?, ?, ?, ?, 'sending', ?, ?, ?, ?)`,
      ).run(
        sealed.id,
        sender,
        sealed.sealed,
        cancelProof,
        resultKey,
        phone,
        now,
        at,
        isRemote ? 1 : 0,
        expiresAt,
      );
      db.prepare("INSERT INTO asked_access VALUES (?, ?)").run(
        sealed.id,
        access,
      );
      return { sealed, at };
    });
  }

  /** Names what is in the way only to someone who may know about it. */
  #checkNothingElse(
    db: DatabaseSync,
    phone: string,
    isRemote: boolean,
    isKnown: (sender: string) => boolean,
  ): void {
    const [send] = this.#waiting(db);
    if (send) {
      const id = send.id as string;
      if (isRemote && !this.#isRemote(db, id)) throw new LataError(CANNOT_ASK);
      throw new LataError(
        `The user was not asked, because a send is waiting for their approval (send_id ${id}), and only one thing can at a time. Try again later.`,
      );
    }
    const others = db
      .prepare("SELECT * FROM asked_sender WHERE answer = 'waiting'")
      .all() as Row[];
    for (const other of others) {
      const sender = other.sender as string;
      if (isKnown(sender) || !this.#askedSender(db, sender, phone)) continue;
      if (isRemote && !other.is_remote) throw new LataError(CANNOT_ASK);
      throw new LataError(
        `The user was not asked, because they haven't answered yet about another sender, ${sender}. Try again later.`,
      );
    }
  }

  /**
   * Only now does it take the place of a request about another sender, because
   * that may still be on the phone if this one never got there. An earlier one
   * about the same sender stays: the user may answer either.
   */
  finishSenderPush(
    sealedId: string,
    state: Exclude<PushState, "sending">,
  ): void {
    this.#change((db) => {
      db.prepare("UPDATE asked_sender SET state = ? WHERE sealed_id = ?").run(
        state,
        sealedId,
      );
      if (state === "failed" || state === "gone") return;
      const others = db
        .prepare(
          // Unless this one has ended by now. Then another may be newer.
          `SELECT DISTINCT other.sender FROM asked_sender other
           JOIN asked_sender own ON own.sealed_id = ?
           WHERE own.answer = 'waiting' AND other.answer = 'waiting'
             AND other.sender <> own.sender`,
        )
        .all(sealedId);
      for (const { sender } of others) {
        this.#closeSenders(db, "replaced", { sender: sender as string });
      }
    });
  }

  /** What it takes to check an answer about a sender, while it is waiting. */
  pushedSender(
    sealedId: string,
  ): { cancelProof: string; resultKey: string; phone: string } | null {
    const row = this.#open()
      .prepare(
        `SELECT cancel_proof, result_key, phone FROM asked_sender
         WHERE sealed_id = ? AND answer = 'waiting' AND expires_at > ?`,
      )
      .get(sealedId, this.#now());
    if (!row) return null;
    return {
      cancelProof: row.cancel_proof as string,
      resultKey: row.result_key as string,
      phone: row.phone as string,
    };
  }

  /**
   * Does what the user chose in the app about a sender. The caller must have
   * checked that it was the user. `allow` gets the sender that the user was
   * shown. If it throws, the request goes on waiting. Returns false if it isn't
   * waiting any more.
   */
  answerSender(
    sealedId: string,
    action: "approve" | "cancel",
    allow: (sender: string) => void,
  ): boolean {
    return this.#change((db) => {
      this.#expire(db);
      const row = db
        .prepare(
          `SELECT sender FROM asked_sender
           WHERE sealed_id = ? AND answer = 'waiting'`,
        )
        .get(sealedId);
      if (!row) return false;
      const sender = row.sender as string;
      if (action === "approve") allow(sender);
      this.#closeSenders(db, action === "approve" ? "allowed" : "declined", {
        sender,
      });
      return true;
    });
  }

  /**
   * Ends whatever is waiting about a sender, without an answer, so agents can
   * ask again. Returns false if nothing was.
   */
  cancelSenders(): boolean {
    return this.#change((db) => {
      this.#expire(db);
      const waiting = db
        .prepare("SELECT 1 FROM asked_sender WHERE answer = 'waiting'")
        .get();
      this.#closeSenders(db, "cancelled");
      return waiting !== undefined;
    });
  }

  /** The user allowed a sender on the Mac, whatever they said before. */
  settleSender(sender: string): void {
    this.#change((db) => {
      this.#closeSenders(db, "allowed", { sender });
      db.prepare(
        "DELETE FROM asked_sender WHERE sender = ? AND answer = 'declined'",
      ).run(sender);
    });
  }

  /** Ends what is waiting about one sender, or about any. */
  #closeSenders(
    db: DatabaseSync,
    answer: "allowed" | "declined" | "replaced" | "cancelled",
    {
      sender = null,
      onlyRemote = false,
      keep = null,
    }: {
      sender?: string | null;
      onlyRemote?: boolean;
      keep?: string | null;
    } = {},
  ): void {
    // The rest of the row still counts toward the hourly limit.
    db.prepare(
      `UPDATE asked_sender SET answer = ?1, answered_at = ?2, sealed = NULL,
         cancel_proof = NULL, result_key = NULL
       WHERE answer = 'waiting' AND sender = coalesce(?3, sender)
         AND (?4 = 0 OR (is_remote = 1 AND (?5 IS NULL OR ?5 IS NOT (
           SELECT access FROM asked_access a
           WHERE a.sealed_id = asked_sender.sealed_id))))`,
    ).run(answer, this.#now(), sender, onlyRemote ? 1 : 0, keep);
  }

  /** An open request that the user was sent a notification about. */
  pushed(sealedId: string): {
    cancelProof: string;
    resultKey: string;
    phone: string;
    /** How many more texts approving it allows. Null if only its own. */
    alsoAllows: number | null;
    /** Whether the user could choose to allow the recipient from now on. */
    offersAllow: boolean;
  } | null {
    const row = this.#open()
      .prepare(
        `SELECT cancel_proof, result_key, phone, a.texts,
           o.request_id AS offer FROM push
         JOIN request r ON r.id = push.request_id
         LEFT JOIN allowance a ON a.request_id = r.id
         LEFT JOIN offer o ON o.request_id = r.id
         WHERE sealed_id = ? AND sealed IS NOT NULL AND r.expires_at > ?`,
      )
      .get(sealedId, this.#now());
    if (!row) return null;
    return {
      cancelProof: row.cancel_proof as string,
      resultKey: row.result_key as string,
      phone: row.phone as string,
      alsoAllows: row.texts === null ? null : Number(row.texts),
      offersAllow: row.offer !== null,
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
   * `allow` is set if they also allowed the recipient. It gets the saved one, and
   * if it fails, nothing is approved.
   * Returns how many texts, or null if it isn't waiting any more.
   */
  answerPush(
    sealedId: string,
    action: "approve" | "cancel",
    isTold = false,
    allow: ((target: Target) => void) | null = null,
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
      if (action === "cancel") return this.#cancel(db, id);
      const count = this.#approve(db, id, isTold);
      if (count !== null && allow) allow(this.#onlyTarget(db, id));
      return count;
    });
  }

  #onlyTarget(db: DatabaseSync, id: string): Target {
    const [row, ...others] = db
      .prepare("SELECT kind, target FROM item WHERE request_id = ?")
      .all(id) as Row[];
    if (!row || others.length > 0) throw new Error("Not for one recipient");
    return toTarget(row);
  }

  /**
   * The encrypted content of an open approval. Strangers can cause this, so it
   * only reads, and never makes a lata that is sending wait. It is only for
   * the phone it was sent to, while that is still the paired one.
   */
  sealed(
    sealedId: string,
    pairedPhone: () => string | null,
  ): Uint8Array | null {
    const row = this.#open()
      .prepare(
        `SELECT sealed, phone FROM push
         JOIN request r ON r.id = request_id
         WHERE sealed_id = ?1 AND r.expires_at > ?2
         UNION ALL
         SELECT sealed, phone FROM asked_sender
         WHERE sealed_id = ?1 AND expires_at > ?2`,
      )
      .get(sealedId, this.#now());
    if (!row?.sealed || row.phone !== pairedPhone()) return null;
    return row.sealed as Uint8Array;
  }

  /**
   * Cancels what hasn't been handed to Messages, in one request or in all. If
   * approving it allowed more texts, that ends too.
   * Returns how many texts.
   */
  cancel(id: string | null): number {
    return this.#change((db) => this.#cancel(db, id));
  }

  /**
   * Cancels all that came through hilo, except with the access that has the ID
   * `keep`. Returns how many texts.
   */
  cancelRemote(keep: string | null = null): number {
    if (!this.#db && !existsSync(this.#path)) return 0;
    return this.#change((db) => {
      this.#closeSenders(db, "cancelled", { onlyRemote: true, keep });
      return this.#cancelRemoteTexts(db, keep);
    });
  }

  /** The same, but the user can still answer about a sender. */
  cancelRemoteTexts(): number {
    if (!this.#db && !existsSync(this.#path)) return 0;
    return this.#change((db) => this.#cancelRemoteTexts(db, null));
  }

  #cancelRemoteTexts(db: DatabaseSync, keep: string | null): number {
    return db
      .prepare(
        // One from an earlier version has no access, so NULL.
        `SELECT request_id AS id FROM remote
         LEFT JOIN remote_access USING (request_id)
         WHERE ?1 IS NULL OR access IS NOT ?1`,
      )
      .all(keep)
      .reduce((sum, { id }) => sum + this.#cancel(db, id as string), 0);
  }

  #cancel(db: DatabaseSync, id: string | null): number {
    // A text being sent can't be stopped, but this stops its fallback.
    db.prepare(
      "UPDATE request SET paused = 'by_user' WHERE id = coalesce(?, id)",
    ).run(id);
    // If it certainly isn't sent, this stops it from going back in the queue.
    db.prepare(
      "INSERT OR IGNORE INTO cancelled SELECT id FROM request WHERE id = coalesce(?, id)",
    ).run(id);
    const { changes } = db
      .prepare(
        `UPDATE item SET state = 'cancelled', text = NULL, settled_at = ?
         WHERE request_id = coalesce(?, request_id) AND state = 'queued'`,
      )
      .run(this.#now(), id);
    this.#closeApprovals(db);
    this.#allowNoMore(db, id);
    return Number(changes);
  }

  /** Forgets approvals that are no longer needed. */
  #closeApprovals(db: DatabaseSync): void {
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
  }

  /** Whether to try another service, after a text has failed. */
  canRetry(item: Item): boolean {
    const request = this.#open()
      .prepare(
        `SELECT 1 FROM request WHERE id = ? AND paused IS NOT 'by_user'
         AND id NOT IN (SELECT request_id FROM cancelled)`,
      )
      .get(item.requestId);
    return request !== undefined;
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
   * Whether this process is the one that sends. Only one does at a time, because
   * macOS can let one control Messages and not another. The main one takes the
   * job from any other, which then finishes only what it has begun. Another can
   * have it once the one that does it has stopped. What one wasn't allowed to
   * do, the next one tries again.
   */
  takeJob(owner: string, isMain: boolean): boolean {
    return this.#change((db) => {
      const now = this.#now();
      const row = db.prepare("SELECT * FROM sender").get();
      // Also in case the clock was set back.
      const age = row ? Math.abs(now - Number(row.touched_at)) : 0;
      if (row?.owner === owner) {
        if (age < SENDER_TOUCH_MS) return true;
      } else if (row && age < SENDER_STALE_MS) {
        if (!isMain || row.is_main === 1) return false;
      }
      db.prepare("INSERT OR REPLACE INTO sender VALUES (1, ?, ?, ?)").run(
        owner,
        isMain ? 1 : 0,
        now,
      );
      if (row?.owner !== owner) {
        db.exec(
          `UPDATE request SET paused = NULL
           WHERE paused IN ('not_permitted', 'messages_unreadable')
             AND EXISTS (SELECT 1 FROM item WHERE request_id = request.id
               AND state = 'queued')`,
        );
      }
      return true;
    });
  }

  /** Lets another process send right away. */
  leaveJob(owner: string): void {
    this.#change((db) =>
      db.prepare("DELETE FROM sender WHERE owner = ?").run(owner),
    );
  }

  /**
   * Takes the next text to send, if it is time for one. Single texts go ahead
   * of batches. A request can have only so many texts without a result yet, so
   * that a batch can't run far ahead of its failures.
   */
  claim(
    owner: string,
    gapMs: number,
    maxUnsettled: number,
    access: string | null = null,
  ): Item | null {
    return this.#change((db) => {
      const now = this.#now();
      this.#expire(db);
      if (this.#isWaiting(db)) return null;
      const row = db
        .prepare(
          `SELECT i.*, a.members, reply.since, reply.message_row,
             reply.handles FROM item i
           JOIN request r ON r.id = i.request_id
           LEFT JOIN audience a ON a.item_id = i.id
           LEFT JOIN reply ON reply.request_id = r.id
           WHERE i.state = 'queued' AND r.waiting IS NULL AND r.paused IS NULL
             AND (SELECT count(*) FROM item WHERE request_id = r.id
                  AND state = 'sending') < ?
             AND (r.id NOT IN (SELECT request_id FROM remote) OR ? = (
               SELECT access FROM remote_access WHERE request_id = r.id))
             -- Otherwise one message could count as the result of both.
             AND NOT EXISTS (
               SELECT 1 FROM item same WHERE same.state = 'sending'
               AND same.kind = i.kind AND same.target = i.target
               AND same.text = i.text)
           ORDER BY (SELECT count(*) FROM item WHERE request_id = r.id) > 1,
             r.created_at, i.id
           LIMIT 1`,
        )
        .get(maxUnsettled, access) as Row | undefined;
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

  /**
   * Puts back a text that certainly wasn't sent. A reason pauses its request,
   * unless another process sends by now, which may not have that problem.
   */
  release(item: Item, owner: string, reason: Paused | null): void {
    this.#change((db) => {
      const { changes } = db
        .prepare(
          `UPDATE item SET state = 'queued', owner = NULL, baseline = NULL
           WHERE id = ? AND owner = ? AND state = 'sending'`,
        )
        .run(item.id, owner);
      this.#dropCancelled(db);
      const sender = db.prepare("SELECT owner FROM sender").get();
      const isOurs = !sender || sender.owner === owner;
      if (changes === 1 && reason && isOurs) {
        this.#pause(db, item.requestId, reason);
      }
    });
  }

  /** Gives up on a text that wasn't sent, and no longer may be. */
  drop(
    item: Item,
    owner: string,
    state: "group_changed" | "already_answered",
  ): void {
    this.#change((db) =>
      db
        .prepare(
          `UPDATE item SET state = ?, text = NULL, settled_at = ?
           WHERE id = ? AND owner = ? AND state = 'sending'`,
        )
        .run(state, this.#now(), item.id, owner),
    );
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
          `SELECT item.*, reply.since, reply.message_row, reply.handles
           FROM item
           LEFT JOIN reply USING (request_id)
           WHERE state = 'sending' AND touched_at < ?`,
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
      this.#dropCancelled(db);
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

  /** For texts that came back to the queue after the user cancelled them. */
  #dropCancelled(db: DatabaseSync): void {
    db.prepare(
      `UPDATE item SET state = 'cancelled', text = NULL, settled_at = ?
       WHERE state = 'queued'
         AND request_id IN (SELECT request_id FROM cancelled)`,
    ).run(this.#now());
  }

  /**
   * What the user paused stays so, because lata can end other pauses. The user
   * can also pause while the last text is being sent, in case it comes back.
   */
  #pause(db: DatabaseSync, id: string, reason: Paused): void {
    db.prepare(
      `UPDATE request SET paused = ?1
       WHERE id = ?2 AND paused IS NOT 'by_user' AND EXISTS (
         SELECT 1 FROM item WHERE request_id = request.id AND (
           state = 'queued' OR (state = 'sending' AND ?1 = 'by_user')))`,
    ).run(reason, id);
  }

  #expire(db: DatabaseSync): void {
    const now = this.#now();
    // Texts from an earlier version to the user, about approving. They can hold
    // a key and a code, so they must never go out now.
    db.exec(
      `DELETE FROM request WHERE id IN (
         SELECT request_id FROM item WHERE kind IN ('notice', 'answer'))`,
    );
    db.prepare(
      `UPDATE item SET state = 'expired', text = NULL, settled_at = ?
       WHERE state = 'queued' AND request_id IN (
         SELECT id FROM request WHERE expires_at <= ?)`,
    ).run(now, now);
    // Kept for a day, so that agents can't ask again about one that the user
    // declined.
    db.prepare(
      `DELETE FROM asked_sender WHERE expires_at <= ?1
         AND (answered_at IS NULL OR answered_at <= ?1 - ${DAY_MS})`,
    ).run(now);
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
