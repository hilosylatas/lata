import type { FollowedText } from "../send/outbox.ts";

/**
 * The app asks every 4 seconds, so this takes about 20. The process that sends a
 * text checks in every 10.
 */
const QUESTIONS = 6;
/** Far more than anyone follows at once. */
const MAX_TEXTS = 1000;

/**
 * Tells whether the process sending a text has stopped, for one that can't see
 * the others. It counts questions instead of time, because the clock jumps when
 * the Mac wakes, before the sending process has had a chance to check in.
 */
export class StoppedSends {
  /** How often each text was seen without a sign of life in between. */
  readonly #seen = new Map<number, { touchedAt: number; count: number }>();

  /** What to tell the app. Call it once for each question. */
  stateOf({ state, stale }: FollowedText): FollowedText["state"] {
    if (!stale) return state;
    const { id, touchedAt } = stale;
    const last = this.#seen.get(id);
    const count = last?.touchedAt === touchedAt ? last.count + 1 : 1;
    if (!last && this.#seen.size >= MAX_TEXTS) this.#seen.clear();
    this.#seen.set(id, { touchedAt, count });
    return count >= QUESTIONS ? stale.state : state;
  }
}
