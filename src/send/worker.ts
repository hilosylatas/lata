import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import type { Config } from "../config.ts";
import { BusyError, type ChatDb } from "../db/connection.ts";
import { latestRowId } from "../db/queries.ts";
import type { SendWithMessages, Service, Target } from "./messages-app.ts";
import type { Item, Outbox } from "./outbox.ts";
import { findSent, type Outcome, outcomeOf } from "./verify.ts";

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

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
function servicesFor(target: Target): Service[] {
  return target.kind === "person" && target.handle.startsWith("+")
    ? ["iMessage", "SMS"]
    : ["iMessage"];
}

/** Sends what is in the outbox, one text at a time, and checks each one. */
export class SendWorker {
  readonly #outbox: Outbox;
  readonly #chatDb: ChatDb;
  readonly #send: SendWithMessages;
  readonly #config: Pick<
    Config,
    "defaultCountryCode" | "sendGapSeconds" | "sendPauseAfter"
  >;
  readonly #timing: Timing;
  readonly #owner = randomUUID();
  /** The texts being worked on, by item id. */
  readonly #busy = new Map<number, Promise<void>>();
  #timer: NodeJS.Timeout | undefined;

  constructor(options: {
    outbox: Outbox;
    chatDb: ChatDb;
    send: SendWithMessages;
    config: Pick<
      Config,
      "defaultCountryCode" | "sendGapSeconds" | "sendPauseAfter"
    >;
    timing?: Partial<Timing>;
  }) {
    this.#outbox = options.outbox;
    this.#chatDb = options.chatDb;
    this.#send = options.send;
    this.#config = options.config;
    this.#timing = { ...TIMING, ...options.timing };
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
      for (const service of servicesFor(item.target)) {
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
      after = this.#chatDb.read(latestRowId);
    } catch (error) {
      // Without this, there would be no way to tell what happened. If the
      // database is only busy, the text gets another turn.
      const reason = error instanceof BusyError ? null : "messages_unreadable";
      this.#outbox.release(item, this.#owner, reason);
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
      this.#outbox.release(item, this.#owner, "not_permitted");
      return null;
    }
    if (answer === "not_found") {
      return { outcome: "failed", service, guid: null };
    }
    return UNCONFIRMED;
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
