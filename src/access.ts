import { randomUUID } from "node:crypto";
import { z } from "zod";
import { LataError } from "./errors.ts";
import { JsonFile } from "./json-file.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

const schema = z.object({
  /**
   * The hostname whose certificates hilo checked. Null while access is off. Only
   * that one, or checking a test hostname could turn on access for the real one.
   */
  on_for: z.string().min(1).nullable(),
  /**
   * New each time access is turned on. Requests from remote agents are saved with
   * it, so that whatever they asked for before a pause never goes out.
   */
  on_id: z.string().default(""),
  /** When the user was alerted in the last day. */
  alerts: z.array(z.number()).default([]),
  /** Whether the user hasn't answered the last alert on the Mac. */
  unanswered: z.boolean().default(false),
});
type AccessFile = z.infer<typeof schema>;

const EMPTY = schema.parse({ on_for: null });

/** Only hilo can do this, because it has to check the certificates first. */
const RESUME = "run npm run access -- resume in the hilo folder on the Mac";
export const HOW_TO_RESUME = `To turn it on, ${RESUME}. If hilo doesn't have that command, update hilo first.`;
/** For agents. */
export const ACCESS_IS_OFF = `The user turned off remote access to their messages, or hasn't turned it on yet. Only the user can turn it on. They can ${RESUME}, and have to update hilo first if it doesn't have that command.`;

/**
 * Whether agents that connect through hilo have access. The file is the
 * permission, so that without a valid one, they don't.
 */
export class RemoteAccess {
  readonly #file: JsonFile<AccessFile>;
  readonly #host: string | null;
  /** What `cancelOld` last dealt with: the ID, or null if access was off. */
  #handled: string | null | undefined;

  /** `host` is the hostname that hilo serves. Without it, access is off. */
  constructor(path: string, host: string | null) {
    this.#host = host;
    this.#file = new JsonFile<AccessFile>(
      path,
      schema,
      EMPTY,
      "remote access",
      RESUME,
    );
  }

  /** For which hostname access is on, whichever one hilo serves. */
  state(): { onFor: string | null; id: string; isReadable: boolean } {
    try {
      const { on_for: onFor, on_id: id } = this.#file.read();
      return { onFor, id, isReadable: true };
    } catch {
      return { onFor: null, id: "", isReadable: false };
    }
  }

  /** The ID that requests need, or null if access is off. */
  id(): string | null {
    const { onFor, id } = this.state();
    return this.#host !== null && onFor === this.#host ? id : null;
  }

  /** The same for a lata on the Mac, which doesn't know what hilo serves. */
  idForAny(): string | null {
    const { onFor, id } = this.state();
    return onFor === null ? null : id;
  }

  isOn(): boolean {
    return this.id() !== null;
  }

  /** Returns the ID to save with a request. Throws if access is off. */
  check(): string {
    const id = this.id();
    if (id === null) throw new LataError(ACCESS_IS_OFF);
    return id;
  }

  /**
   * Throws unless the file says that access is off for every hostname. Otherwise
   * returns how many texts this cancelled, or null if it couldn't.
   */
  pause(cancelRemote: () => number): number | null {
    try {
      this.#file.update((value) => ({
        value: { ...value, on_for: null },
        result: undefined,
      }));
    } catch (error) {
      const { onFor, isReadable } = this.state();
      if (onFor !== null) throw error;
      // It counts as off now, but may be readable again later, and say "on".
      if (!isReadable) this.#file.replace(() => EMPTY);
    }
    // Only now, so that nothing can be added after this.
    try {
      return cancelRemote();
    } catch {
      return null;
    }
  }

  /**
   * For the lata that hilo runs: cancels what agents asked for before access was
   * last off, or all of it while it is. No lata would send it, but the user
   * should see what became of it. The command that paused it may have had another
   * outbox. `cancelRemote` gets the ID to keep. Returns how many texts that was.
   */
  cancelOld(cancelRemote: (keep: string | null) => number): number {
    const id = this.id();
    if (this.#handled === id) return 0;
    const count = cancelRemote(id);
    this.#handled = id;
    return count;
  }

  /** Replaces the file, even a damaged one. Only for hilo's command. */
  resume(host: string): void {
    const name = host.toLowerCase();
    this.#file.replace((old) => ({
      ...EMPTY,
      on_for: name,
      // If it was on already, nothing has to be cancelled.
      on_id: old?.on_for === name ? old.on_id : randomUUID(),
    }));
  }

  /** When the user was alerted in the day before. */
  alerts(now: number): number[] {
    // One from a clock that was far ahead doesn't count.
    return this.#file
      .read()
      .alerts.filter((time) => Math.abs(now - time) < DAY_MS);
  }

  recordAlert(now: number, { isAnswered = false } = {}): void {
    const alerts = [...this.alerts(now), now];
    this.#file.update((value) => ({
      value: { ...value, alerts, unanswered: !isAnswered },
      result: undefined,
    }));
  }

  /** Whether the user may not have seen the last alert. Not after a day. */
  isUnanswered(now: number): boolean {
    return this.#file.read().unanswered && this.alerts(now).length > 0;
  }

  recordAnswer(): void {
    this.#file.update((value) => ({
      value: { ...value, unanswered: false },
      result: undefined,
    }));
  }
}
