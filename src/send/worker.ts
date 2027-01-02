import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import type { Config } from "../config.ts";
import { BusyError, type ChatDb } from "../db/connection.ts";
import { chatByGuid, chatParticipants, latestRowId } from "../db/queries.ts";
import { isAnsweredSince } from "./answered.ts";
import type { SendWithMessages, Service } from "./messages-app.ts";
import type { Item, Outbox, Paused } from "./outbox.ts";
import { findSent, type Outcome, outcomeOf } from "./verify.ts";

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** How often to log the same problem, which can happen every second. */
const PROBLEM_LOG_MS = 60_000;

type WorkerConfig = Pick<
  Config,
  "defaultCountryCode" | "sendGapSeconds" | "sendPauseAfter"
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

/** An iMessage to a phone number can fall back to SMS or RCS. */
function servicesFor({ target }: Item): Service[] {
  return target.kind === "person" && target.handle.startsWith("+")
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

/** What may have changed since a text was added, or since it last failed. */
function reasonToStop(
  db: Parameters<typeof chatByGuid>[0],
  item: Item,
  countryCode: string,
): "group_changed" | "already_answered" | null {
  if (hasNewMember(db, item)) return "group_changed";
  const { target, unansweredSince } = item;
  if (
    unansweredSince !== null &&
    isAnsweredSince(db, target, unansweredSince, countryCode)
  ) {
    return "already_answered";
  }
  return null;
}

/** Sends what is in the outbox, one text at a time, and checks each one. */
export class SendWorker {
  readonly #outbox: Outbox;
  readonly #chatDb: ChatDb;
  readonly #send: SendWithMessages;
  readonly #config: WorkerConfig;
  readonly #timing: Timing;
  readonly #isMain: boolean;
  readonly #access: () => string | null;
  readonly #prepare: () => void;
  readonly #log: (text: string) => void;
  readonly #logError: (text: string) => void;
  /** When each problem was last logged. */
  readonly #problems = new Map<string, number>();
  readonly #owner = randomUUID();
  /** The texts being worked on, by item id. */
  readonly #busy = new Map<number, Promise<void>>();
  #timer: NodeJS.Timeout | undefined;

  constructor(options: {
    outbox: Outbox;
    chatDb: ChatDb;
    send: SendWithMessages;
    config: WorkerConfig;
    /**
     * The ID of the access that remote agents have, or null if it is off. Texts
     * that they asked for with any other aren't sent.
     */
    access: () => string | null;
    timing?: Partial<Timing>;
    /** Always runs, so it does the sending for every lata. */
    isMain?: boolean;
    /** Runs before each look for something to send. If it throws, nothing is. */
    prepare?: () => void;
    /** Gets what became of each text, without who it was for or what it said. */
    log?: (text: string) => void;
  }) {
    this.#outbox = options.outbox;
    this.#chatDb = options.chatDb;
    this.#send = options.send;
    this.#config = options.config;
    this.#timing = { ...TIMING, ...options.timing };
    this.#isMain = options.isMain ?? false;
    this.#access = options.access;
    this.#prepare = options.prepare ?? (() => {});
    this.#log = options.log ?? (() => {});
    this.#logError = options.log ?? ((text) => console.error(`lata: ${text}`));
  }

  /**
   * Sends until the client's connection ends. The text being sent is finished
   * then, and the rest stay in the outbox.
   */
  start(client: Readable): void {
    this.#timer = setInterval(() => this.#next(), this.#timing.idleMs);
    this.#timer.unref();
    for (const event of ["end", "close"]) {
      client.once(event, () => this.#end());
    }
  }

  /** Resolves when nothing is being sent. */
  async stop(): Promise<void> {
    this.#end();
    await Promise.all(this.#busy.values());
  }

  #end(): void {
    if (!this.#timer) return;
    clearInterval(this.#timer);
    this.#timer = undefined;
    try {
      this.#outbox.leaveJob(this.#owner);
    } catch (error) {
      // Another lata takes over a little later.
      this.#logProblem(error);
    }
  }

  #next(): void {
    try {
      if (!this.#outbox.takeJob(this.#owner, this.#isMain)) return;
      for (const item of this.#outbox.recover(
        this.#owner,
        new Set(this.#busy.keys()),
      )) {
        this.#track(item, this.#findOut(item));
      }
      this.#prepare();
      const { sendPauseAfter } = this.#config;
      const item = this.#outbox.claim(
        this.#owner,
        this.#gapMs(),
        sendPauseAfter,
        this.#access(),
      );
      if (item) this.#track(item, this.#deliver(item));
    } catch (error) {
      this.#logProblem(error);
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
    const now = performance.now();
    const last = this.#problems.get(name);
    if (last !== undefined && now - last < PROBLEM_LOG_MS) return;
    this.#problems.set(name, now);
    this.#logError(`problem while sending (${name})`);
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
      let failed: Result | null = null;
      for (const service of servicesFor(item)) {
        const attempt = await this.#attempt(item, service, failed);
        // Already back in the outbox, or taken over.
        if (!attempt) return;
        result = attempt;
        // Trying again after anything less certain could text someone twice.
        if (result.outcome !== "failed" || !this.#outbox.canRetry(item)) break;
        failed = result;
      }
      this.#settle(item, result);
    } finally {
      clearInterval(touch);
    }
  }

  /**
   * Returns null if the text went back in the outbox, or isn't this process's any
   * more. One that has failed never goes back: the user can have Messages try it
   * again in the meantime, and would then text someone twice. So if the next
   * attempt can't be made right away, `failed` is the result.
   */
  async #attempt(
    item: Item,
    service: Service,
    failed: Result | null,
  ): Promise<Result | null> {
    const { target, text } = item;
    if (text === null) return UNCONFIRMED;
    let after: number;
    try {
      const { latest, stop } = this.#chatDb.read((db) => ({
        latest: latestRowId(db),
        stop: reasonToStop(db, item, this.#config.defaultCountryCode),
      }));
      if (stop) {
        this.#outbox.drop(item, this.#owner, stop);
        this.#log(`a text was not sent (${stop})`);
        return null;
      }
      after = latest;
    } catch (error) {
      // Without this, there would be no way to tell what happened. If the
      // database is only busy, the text gets another turn.
      if (failed) return failed;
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
      if (failed) return failed;
      this.#putBack(item, "not_permitted");
      return null;
    }
    if (answer === "not_found") {
      // Keeps the message that failed, in case the user has Messages try it again.
      return failed ?? { outcome: "failed", service, guid: null };
    }
    return UNCONFIRMED;
  }

  /** For a text that certainly wasn't sent. */
  #putBack(item: Item, reason: Paused | null): void {
    if (reason) this.#log(`a text was not sent (${reason})`);
    this.#outbox.release(item, this.#owner, reason);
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

  /**
   * For a text whose process stopped before it saw a result. This never sends it
   * again, not even by SMS if it failed. See #attempt.
   */
  async #findOut(item: Item): Promise<void> {
    const found =
      item.baseline === null
        ? null
        : await this.#watch(item, item.baseline, this.#timing.problemMs);
    this.#settle(item, found ?? UNCONFIRMED);
  }

  #settle(item: Item, result: Result): void {
    this.#outbox.settle(item, this.#owner, result, this.#config.sendPauseAfter);
    const { outcome, service } = result;
    this.#log(`a text: ${outcome}${service ? ` (${service})` : ""}`);
  }
}
