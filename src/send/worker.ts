import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import type { Config } from "../config.ts";
import { BusyError, type ChatDb } from "../db/connection.ts";
import {
  chatByGuid,
  chatParticipants,
  directChats,
  latestRowId,
  type MessageRow,
  messageByGuid,
  messagesInChatAfter,
  sentBetween,
} from "../db/queries.ts";
import { msToAppleTime } from "../decode/timestamp.ts";
import { LataError } from "../errors.ts";
import { isNoise } from "../filters.ts";
import { messageText } from "../tools/messages.ts";
import { ANSWERS, readAnswer } from "./approval.ts";
import type { SendWithMessages, Service } from "./messages-app.ts";
import type { Answer, Asked, Item, Outbox, Paused } from "./outbox.ts";
import { OwnAddresses } from "./own-addresses.ts";
import { findSent, type Outcome, outcomeOf } from "./verify.ts";

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Most messages to look through for a reply in each chat. */
const MAX_REPLIES = 2000;
/** How far apart the dates of the two copies of a reply can be. */
const COPIES_NS = 5_000_000_000n;
/** How many messages, in any chat, can come between the two copies. */
const COPIES_ROWS = 1000;
/** The phone's clock can be behind the Mac's. */
const CLOCK_MS = 60_000;

type WorkerConfig = Pick<
  Config,
  "approval" | "defaultCountryCode" | "sendGapSeconds" | "sendPauseAfter"
>;

export interface Timing {
  /** How often to look for something to send. */
  idleMs: number;
  /** How often to look for a sent message. */
  checkMs: number;
  /** How long to wait for a result before calling it unconfirmed. */
  resultMs: number;
  /** The same, when Messages reported a problem and probably sent nothing. */
  problemMs: number;
  touchMs: number;
}

const TIMING: Timing = {
  idleMs: 1000,
  checkMs: 250,
  resultMs: 120_000,
  problemMs: 5000,
  touchMs: 10_000,
};

type Result = {
  outcome: Outcome;
  service: string | null;
  guid: string | null;
};

const UNCONFIRMED: Result = {
  outcome: "unconfirmed",
  service: null,
  guid: null,
};

/**
 * An iMessage to a phone number can fall back to SMS or RCS. A text to the user
 * can't, because it holds a key, and only a reply by iMessage counts.
 */
function servicesFor({ target, isNotice }: Item): Service[] {
  return !isNotice && target.kind === "person" && target.handle.startsWith("+")
    ? ["iMessage", "SMS"]
    : ["iMessage"];
}

/** Whether a group has someone who wasn't in it when the text was added. */
function hasNewMember(
  db: Parameters<typeof chatByGuid>[0],
  { target, members }: Item,
): boolean {
  if (target.kind === "person") return false;
  const chat = chatByGuid(db, target.guid);
  const known = new Set(members);
  return (
    chat !== null &&
    chatParticipants(db, chat.rowId).some((handle) => !known.has(handle))
  );
}

/** Sends what is in the outbox, one text at a time, and checks each one. */
export class SendWorker {
  readonly #outbox: Outbox;
  readonly #chatDb: ChatDb;
  readonly #send: SendWithMessages;
  readonly #config: WorkerConfig;
  readonly #timing: Timing;
  readonly #own: OwnAddresses;
  readonly #owner = randomUUID();
  /** The texts being worked on, by item id. */
  readonly #busy = new Map<number, Promise<void>>();
  #timer: NodeJS.Timeout | undefined;

  constructor(options: {
    outbox: Outbox;
    chatDb: ChatDb;
    send: SendWithMessages;
    config: WorkerConfig;
    timing?: Partial<Timing>;
  }) {
    this.#outbox = options.outbox;
    this.#chatDb = options.chatDb;
    this.#send = options.send;
    this.#config = options.config;
    this.#timing = { ...TIMING, ...options.timing };
    this.#own = new OwnAddresses(
      options.chatDb,
      options.config.approval?.notify ?? null,
      options.config.defaultCountryCode,
    );
  }

  /**
   * Sends until the client's connection ends. The text being sent is finished
   * then, and the rest stay in the outbox.
   */
  start(client: Readable): void {
    this.#timer = setInterval(() => this.#next(), this.#timing.idleMs);
    this.#timer.unref();
    for (const event of ["end", "close"]) {
      client.once(event, () => clearInterval(this.#timer));
    }
  }

  /** Resolves when nothing is being sent. */
  async stop(): Promise<void> {
    clearInterval(this.#timer);
    await Promise.all(this.#busy.values());
  }

  #next(): void {
    try {
      this.#readReplies();
    } catch (error) {
      this.#logProblem(error);
    }
    try {
      for (const item of this.#outbox.recover(
        this.#owner,
        new Set(this.#busy.keys()),
      )) {
        this.#track(item, this.#findOut(item));
      }
      const { sendPauseAfter } = this.#config;
      const item = this.#outbox.claim(
        this.#owner,
        this.#gapMs(),
        sendPauseAfter,
      );
      if (item) this.#track(item, this.#deliver(item));
    } catch (error) {
      this.#logProblem(error);
    }
  }

  /**
   * Looks for the user's answers to texts that asked for approval. Only what
   * the user sent by iMessage, in a chat with themselves, counts.
   *
   * Messages usually stores such a text twice: as sent, and as received. It can
   * leave out the first, so either counts, but only once.
   *
   * What lata sends for an agent to an address that it doesn't know is the
   * user's also comes back as a received copy. That one never counts.
   */
  #readReplies(): void {
    const { approval } = this.#config;
    if (!approval) return;
    const last = this.#outbox.lastAsked();
    if (!last) return;
    const open = this.#outbox.approvals();
    const sentByLata = this.#outbox.knownGuids();
    // Before chat.db, so that nothing can be sent and finished in between.
    const beingSent = new Set(this.#outbox.textsBeingSent().map(readAnswer));
    const own = [...this.#own.all()];
    const { asked, latest, after, found } = this.#chatDb.read((db) => {
      const place = <T extends Asked>(entry: T) => {
        const notice = entry.noticeGuid && messageByGuid(db, entry.noticeGuid);
        return {
          ...entry,
          after: notice ? notice.rowId : entry.baseline,
          sentAt: notice ? notice.date : msToAppleTime(entry.askedAt),
          // iCloud can add an old message long after it was sent.
          since: msToAppleTime(entry.askedAt - CLOCK_MS),
        };
      };
      const asked = open.map(place);
      const latest = place(last);
      const after = Math.min(latest.after, ...asked.map(({ after }) => after));
      const found = own
        .flatMap((handle) => directChats(db, handle))
        .flatMap((chat) =>
          messagesInChatAfter(db, chat.rowId, after - COPIES_ROWS, MAX_REPLIES),
        )
        .filter(
          (row) =>
            row.service === "iMessage" &&
            !row.isScheduled &&
            !isNoise(row) &&
            !sentByLata.has(row.guid),
        )
        .map((row) => ({
          rowId: row.rowId,
          guid: row.guid,
          date: row.date,
          isFromMe: row.isFromMe,
          sender: row.sender,
          answer: readAnswer(messageText(row)),
        }))
        .filter(({ answer }) => answer !== null)
        .sort((a, b) => a.rowId - b.rowId);
      const guids = new Set(found.map(({ guid }) => guid));
      const isSentElsewhere = ({ date, answer }: (typeof found)[number]) =>
        sentBetween(
          db,
          after - COPIES_ROWS,
          date - COPIES_NS,
          date + COPIES_NS,
        ).some(
          (row) =>
            !guids.has(row.guid) && readAnswer(messageText(row)) === answer,
        );
      return {
        asked,
        latest,
        after,
        found: found.filter((row) => row.isFromMe || !isSentElsewhere(row)),
      };
    });
    const replies = found.filter((row) => this.#isFromUser(row));
    const waiting = new Set(asked);
    for (const { rowId, guid, date, isFromMe, answer } of replies) {
      if (rowId <= after || this.#outbox.isAnswered(guid)) continue;
      // It may be lata's own. Once that is sent, lata can tell.
      if (beingSent.has(answer)) continue;
      const isSecondCopy = replies.some(
        (other) =>
          other.rowId < rowId &&
          other.isFromMe !== isFromMe &&
          other.answer === answer &&
          other.date - date <= COPIES_NS &&
          date - other.date <= COPIES_NS,
      );
      if (isSecondCopy) continue;
      const about = [...waiting].find((entry) => {
        if (rowId <= entry.after) return false;
        if (answer === entry.code) return date >= entry.since;
        // It doesn't say which request it is about. It could be an earlier one,
        // unless the user wrote it after the text about this one.
        return answer === "c" && !entry.isSending && date > entry.sentAt;
      });
      const say = (text: Answer["text"]) => ({
        guid,
        handle: approval.notify,
        text,
      });
      if (about) {
        waiting.delete(about);
        if (answer === "c") {
          this.#outbox.decline(about.requestId, say(ANSWERS.cancelled));
        } else this.#approve(about.requestId, say(ANSWERS.approved));
      } else if (
        // Until lata has found the latest text, it can't tell.
        !latest.isSending &&
        date >= latest.since
      ) {
        this.#outbox.answer(say(ANSWERS.unmatched));
      }
    }
  }

  /**
   * A received text counts only if it came from an address that the user still
   * uses. This trusts Apple to check who sends an iMessage. The sender of an
   * SMS is easy to fake, so the caller must rule those out.
   */
  #isFromUser({
    isFromMe,
    sender,
  }: Pick<MessageRow, "isFromMe" | "sender">): boolean {
    return isFromMe || this.#own.isCurrent(sender);
  }

  #approve(requestId: string, answer: Answer): void {
    try {
      this.#outbox.approve(requestId, answer);
    } catch (error) {
      // Another lata saw the reply first, or the user answered on the Mac.
      if (!(error instanceof LataError)) throw error;
    }
  }

  #track(item: Item, work: Promise<void>): void {
    this.#busy.set(
      item.id,
      work
        .catch((error) => this.#logProblem(error))
        .finally(() => this.#busy.delete(item.id)),
    );
  }

  /** The error's own text could hold a name, number or text. */
  #logProblem(error: unknown): void {
    const name = error instanceof Error ? error.name : "unknown error";
    console.error(`lata: problem while sending (${name})`);
  }

  #gapMs(): number {
    const [shortest, longest] = this.#config.sendGapSeconds;
    // The outbox stores whole milliseconds.
    return Math.round((shortest + Math.random() * (longest - shortest)) * 1000);
  }

  async #deliver(item: Item): Promise<void> {
    const touch = setInterval(() => {
      try {
        this.#outbox.touch(item, this.#owner);
      } catch (error) {
        this.#logProblem(error);
      }
    }, this.#timing.touchMs);
    try {
      let result = UNCONFIRMED;
      for (const service of servicesFor(item)) {
        const attempt = await this.#attempt(item, service);
        // Already back in the outbox, or taken over.
        if (!attempt) return;
        result = attempt;
        // Trying again after anything less certain could text someone twice.
        if (result.outcome !== "failed" || !this.#outbox.canRetry(item)) break;
      }
      this.#settle(item, result);
    } finally {
      clearInterval(touch);
    }
  }

  async #attempt(item: Item, service: Service): Promise<Result | null> {
    const { target, text } = item;
    if (text === null) return UNCONFIRMED;
    let after: number;
    try {
      const { latest, isChanged } = this.#chatDb.read((db) => ({
        latest: latestRowId(db),
        isChanged: hasNewMember(db, item),
      }));
      if (isChanged) {
        this.#outbox.drop(item, this.#owner, "group_changed");
        return null;
      }
      after = latest;
    } catch (error) {
      // Without this, there would be no way to tell what happened. If the
      // database is only busy, the text gets another turn.
      const reason = error instanceof BusyError ? null : "messages_unreadable";
      this.#putBack(item, reason);
      return null;
    }
    if (!this.#outbox.begin(item, this.#owner, after, this.#gapMs())) {
      return null;
    }
    const answer = await this.#send({ target, service, text });
    const { resultMs, problemMs } = this.#timing;
    const waitMs = answer === "asked" ? resultMs : problemMs;
    const result = await this.#watch(item, after, waitMs);
    if (result) return result;
    if (answer === "not_permitted") {
      this.#putBack(item, "not_permitted");
      return null;
    }
    if (answer === "not_found") {
      return { outcome: "failed", service, guid: null };
    }
    return UNCONFIRMED;
  }

  /** For a text that certainly wasn't sent. */
  #putBack(item: Item, reason: Paused | null): void {
    if (item.isNotice && reason) {
      this.#outbox.drop(item, this.#owner, "failed", reason);
    } else {
      this.#outbox.release(item, this.#owner, reason);
    }
  }

  /** Returns null if no message appeared. */
  async #watch(
    item: Item,
    after: number,
    waitMs: number,
  ): Promise<Result | null> {
    const deadline = performance.now() + waitMs;
    let last: Result | null = null;
    for (;;) {
      const found = this.#look(item, after);
      if (found?.isFinal) return found.result;
      last = found?.result ?? last;
      if (performance.now() >= deadline) return last;
      await sleep(this.#timing.checkMs);
    }
  }

  #look(
    item: Item,
    after: number,
  ): { result: Result; isFinal: boolean } | null {
    const { target, text } = item;
    if (text === null) return null;
    try {
      const others = this.#outbox.knownGuids();
      const row = this.#chatDb.read((db) =>
        findSent(
          db,
          { after, target, text },
          others,
          this.#config.defaultCountryCode,
        ),
      );
      if (!row) return null;
      const outcome = outcomeOf(row);
      return {
        result: {
          outcome: outcome ?? "unconfirmed",
          service: row.service,
          guid: row.guid,
        },
        isFinal: outcome !== null,
      };
    } catch {
      // The database may only be busy. Look again until time runs out.
      return null;
    }
  }

  /** For a text whose process stopped before it saw a result. */
  async #findOut(item: Item): Promise<void> {
    const found =
      item.baseline === null
        ? null
        : await this.#watch(item, item.baseline, this.#timing.problemMs);
    this.#settle(item, found ?? UNCONFIRMED);
  }

  #settle(item: Item, result: Result): void {
    this.#outbox.settle(item, this.#owner, result, this.#config.sendPauseAfter);
  }
}
