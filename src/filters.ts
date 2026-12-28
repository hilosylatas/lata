import type { Config } from "./config.ts";
import { normalizeEntry, normalizeHandle } from "./contacts/normalize.ts";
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
    // Hiding a direct chat by its id hides the person, however they are
    // reached. The id ends with their number or email.
    for (const entry of config.denyChats) {
      const handle = /^[^;]*;-;(.+)$/.exec(decodeChatId(entry) ?? "")?.[1];
      if (handle) this.#deny.add(normalizeHandle(handle, this.#countryCode));
    }
  }

  allows(chat: Chat): boolean {
    if (this.denies(chat)) return false;
    return (
      this.#allow.size === 0 ||
      this.#keysOf(chat).some((key) => this.#allow.has(key))
    );
  }

  /** Whether the user has hidden this chat by name, not just left it out. */
  denies(chat: Pick<Chat, "guid" | "identifier" | "isGroup">): boolean {
    return this.#keysOf(chat).some((key) => this.#deny.has(key));
  }

  #keysOf(chat: Pick<Chat, "guid" | "identifier" | "isGroup">): string[] {
    const keys = [encodeChatId(chat.guid)];
    if (!chat.isGroup) {
      keys.push(normalizeHandle(chat.identifier, this.#countryCode));
    }
    return keys;
  }

  #keys(entries: string[]): Set<string> {
    return new Set(
      entries.flatMap((entry) =>
        decodeChatId(entry) === null
          ? normalizeEntry(entry, this.#countryCode)
          : [entry],
      ),
    );
  }
}
