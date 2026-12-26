import { normalizeHandle } from "../contacts/normalize.ts";
import type { ChatDb } from "../db/connection.ts";
import { ownAddresses } from "../db/queries.ts";
import { msToAppleTime } from "../decode/timestamp.ts";

/** Finding them goes through every message, so don't do it each time. */
const KEEP_MS = 10 * 60 * 1000;
/** An address without messages for longer may belong to someone else now. */
const CURRENT_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The user's own numbers and emails. Messages can show all of them as one
 * conversation, and a reply can be stored under any of them.
 */
export class OwnAddresses {
  readonly #chatDb: ChatDb;
  readonly #notify: string | null;
  readonly #countryCode: string;
  #all = new Set<string>();
  #current = new Set<string>();
  #until = 0;

  /** `notify` is the one lata texts, if the user has set it. */
  constructor(chatDb: ChatDb, notify: string | null, countryCode: string) {
    this.#chatDb = chatDb;
    this.#notify = notify;
    this.#countryCode = countryCode;
  }

  all(): ReadonlySet<string> {
    this.#refresh();
    return this.#all;
  }

  /** Whether an address is the user's, and still in use. */
  isCurrent(address: string | null): boolean {
    if (!address) return false;
    this.#refresh();
    return this.#current.has(normalizeHandle(address, this.#countryCode));
  }

  #refresh(): void {
    if (performance.now() < this.#until) return;
    const since = msToAppleTime(Date.now() - CURRENT_MS);
    const all = new Set<string>();
    const current = new Set<string>();
    for (const { address, last } of this.#chatDb.read(ownAddresses)) {
      const handle = normalizeHandle(address, this.#countryCode);
      all.add(handle);
      if (last >= since) current.add(handle);
    }
    if (this.#notify !== null) {
      all.add(this.#notify);
      current.add(this.#notify);
    }
    this.#all = all;
    this.#current = current;
    this.#until = performance.now() + KEEP_MS;
  }
}
