import { normalizeHandle } from "../contacts/normalize.ts";
import type { ChatDb } from "../db/connection.ts";
import { ownAddresses } from "../db/queries.ts";

/** Finding them goes through every message, so don't do it each time. */
const KEEP_MS = 10 * 60 * 1000;

/**
 * The user's own numbers and emails. Messages can show all of them as one
 * conversation, and a reply can be stored under any of them.
 */
export class OwnAddresses {
  readonly #chatDb: ChatDb;
  readonly #notify: string | null;
  readonly #countryCode: string;
  #handles = new Set<string>();
  #until = 0;

  /** `notify` is the one lata texts, if the user has set it. */
  constructor(chatDb: ChatDb, notify: string | null, countryCode: string) {
    this.#chatDb = chatDb;
    this.#notify = notify;
    this.#countryCode = countryCode;
  }

  all(): ReadonlySet<string> {
    if (performance.now() >= this.#until) {
      const handles = this.#chatDb
        .read(ownAddresses)
        .map((address) => normalizeHandle(address, this.#countryCode));
      if (this.#notify !== null) handles.push(this.#notify);
      this.#handles = new Set(handles);
      this.#until = performance.now() + KEEP_MS;
    }
    return this.#handles;
  }
}
