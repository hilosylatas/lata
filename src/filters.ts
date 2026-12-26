import type { Config } from "./config.ts";
import { normalizeHandle } from "./contacts/normalize.ts";
import { decodeChatId, encodeChatId } from "./cursor.ts";
import type { Chat, MessageRow } from "./db/queries.ts";

/** Rows that are not messages someone wrote. Reactions are handled separately. */
export function isNoise(row: MessageRow): boolean {
  // Group renames, people joining or leaving, location sharing.
  if (row.itemType !== 0) return true;
  // 1000: stickers, 2000s and 3000s: reactions, 4000s: poll votes.
  return row.associatedType >= 1000;
}

/** Applies the allow and deny lists. Entries identify chats, not senders. */
export class ChatFilter {
  readonly #allow: Set<string>;
  readonly #deny: Set<string>;
  readonly #countryCode: string;

  constructor(
    config: Pick<Config, "allowChats" | "denyChats" | "defaultCountryCode">,
  ) {
    this.#countryCode = config.defaultCountryCode;
    this.#allow = this.#keys(config.allowChats);
    this.#deny = this.#keys(config.denyChats);
  }

  allows(chat: Chat): boolean {
    const keys = [encodeChatId(chat.guid)];
    if (!chat.isGroup) {
      keys.push(normalizeHandle(chat.identifier, this.#countryCode));
    }
    if (keys.some((key) => this.#deny.has(key))) return false;
    return this.#allow.size === 0 || keys.some((key) => this.#allow.has(key));
  }

  #keys(entries: string[]): Set<string> {
    return new Set(
      entries.map((entry) =>
        decodeChatId(entry) === null
          ? normalizeHandle(entry, this.#countryCode)
          : entry,
      ),
    );
  }
}
