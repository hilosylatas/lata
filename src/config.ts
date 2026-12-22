import { homedir } from "node:os";
import { join } from "node:path";

export interface Config {
  chatDbPath: string;
  addressBookDir: string;
  /** Country calling code assumed for numbers written without one. */
  defaultCountryCode: string;
  /** Phone numbers, emails, or chat_ids. Empty means every chat is allowed. */
  allowChats: string[];
  /** Phone numbers, emails, or chat_ids. Wins over allowChats. */
  denyChats: string[];
  /** Where filters created through the MCP tools are saved. */
  filtersPath: string;
  /** Where senders the user has allowed are saved. */
  allowedSendersPath: string;
  /** Show messages from people who are neither contacts nor allowed. */
  showUnknownSenders: boolean;
}

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const library = join(homedir(), "Library");
  const defaultCountryCode = (env.LATA_DEFAULT_COUNTRY_CODE || "1").replace(
    /^\+/,
    "",
  );
  if (!/^[1-9]\d{0,2}$/.test(defaultCountryCode)) {
    throw new Error(
      "LATA_DEFAULT_COUNTRY_CODE must be a calling code such as 1 or 44",
    );
  }
  const unknownSenders = env.LATA_UNKNOWN_SENDERS || "withhold";
  if (unknownSenders !== "withhold" && unknownSenders !== "show") {
    throw new Error("LATA_UNKNOWN_SENDERS must be withhold or show");
  }
  const settings = join(library, "Application Support", "lata");
  return {
    chatDbPath: env.LATA_CHAT_DB || join(library, "Messages", "chat.db"),
    addressBookDir:
      env.LATA_ADDRESS_BOOK_DIR ||
      join(library, "Application Support", "AddressBook"),
    defaultCountryCode,
    allowChats: list(env.LATA_ALLOW_CHATS),
    denyChats: list(env.LATA_DENY_CHATS),
    filtersPath: env.LATA_FILTERS_FILE || join(settings, "filters.json"),
    allowedSendersPath:
      env.LATA_ALLOWED_SENDERS_FILE || join(settings, "allowed-senders.json"),
    showUnknownSenders: unknownSenders === "show",
  };
}
