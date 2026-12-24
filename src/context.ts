import type { Config } from "./config.ts";
import { AddressBook } from "./contacts/address-book.ts";
import { ChatDb } from "./db/connection.ts";
import { ChatFilter } from "./filters.ts";
import { SavedFilters } from "./saved-filters.ts";
import { Senders } from "./senders.ts";
import type { ToolContext } from "./tools/messages.ts";

/** Everything the read path needs, set up from the user's configuration. */
export function createContext(config: Config): ToolContext {
  const contacts = new AddressBook(
    config.addressBookDir,
    config.defaultCountryCode,
  );
  return {
    chatDb: new ChatDb(config.chatDbPath),
    contacts,
    senders: new Senders(config, contacts),
    chatFilter: new ChatFilter(config),
    savedFilters: new SavedFilters(config.filtersPath),
    defaultCountryCode: config.defaultCountryCode,
  };
}
