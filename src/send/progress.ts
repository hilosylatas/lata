import type { ItemState } from "./outbox.ts";

/** How many texts of an approved request are done, and how it went. */
export interface Progress {
  sent: number;
  /** They certainly didn't go out. */
  failed: number;
  /** They may have gone out. */
  unclear: number;
  waiting: number;
  is_paused: boolean;
}

export function countProgress(
  states: ItemState[],
  isPaused: boolean,
): Progress {
  const count = (...wanted: ItemState[]) =>
    states.filter((state) => wanted.includes(state)).length;
  return {
    sent: count("delivered", "sent"),
    failed: count(
      "failed",
      "cancelled",
      "expired",
      "group_changed",
      "already_answered",
    ),
    unclear: count("unconfirmed"),
    waiting: count("queued", "sending"),
    // A text that is being sent goes on, so only the rest can be paused.
    is_paused: isPaused && states.includes("queued"),
  };
}
