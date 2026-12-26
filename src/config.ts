import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { LataError } from "./errors.ts";
import { parseRecipient } from "./recipients.ts";

/** How the user approves sends from a phone. */
export interface ApprovalConfig {
  /** The user's own number or email. Replies there approve and cancel. */
  notify: string;
  /** Where the user's hilo is. */
  host: string;
  /** The page that shows what is waiting. */
  page: string;
}

const APPROVAL_PAGE = "https://e.hilosylatas.dev/";

export interface Config {
  chatDbPath: string;
  /** False when the settings name another database, such as a copy. */
  isOwnChatDb: boolean;
  addressBookDir: string;
  /** Country calling code assumed for numbers written without one. */
  defaultCountryCode: string;
  /** Phone numbers, emails, or chat_ids. Empty means every chat is allowed. */
  allowChats: string[];
  /** The user asked for every chat by name, instead of leaving the list empty. */
  allowAllChats: boolean;
  /** Phone numbers, emails, or chat_ids. Wins over allowChats. */
  denyChats: string[];
  /** Where filters created through the MCP tools are saved. */
  filtersPath: string;
  /** Where senders the user has allowed are saved. */
  allowedSendersPath: string;
  /** Show messages from people who are neither contacts nor allowed. */
  showUnknownSenders: boolean;
  /** Where the scheduled export writes messages. Null when not set. */
  exportDir: string | null;
  /** Where the scheduled export keeps its cursor. */
  exportStatePath: string;
  /** How long exported files are kept. */
  exportRetentionHours: number;
  /** How many days back remote requests can read. */
  remoteHistoryDays: number;
  /** How many tool calls remote requests can make in any hour. */
  remoteCallsPerHour: number;
  /** Whether agents can send at all. */
  sendEnabled: boolean;
  /** Replies need no approval this many days after someone known wrote. */
  sendReplyDays: number;
  /** Shortest and longest wait between texts. */
  sendGapSeconds: [number, number];
  /** How many texts agents can send without approval in any hour. */
  sendPerHour: number;
  /** Most texts in one batch. */
  sendBatchSize: number;
  /** A batch pauses after this many texts in a row don't go through. */
  sendPauseAfter: number;
  /** Null when the user can approve only on the Mac. */
  approval: ApprovalConfig | null;
  /** The page that shows what is waiting, and that a phone installs. */
  approvalPage: string;
  /** Where texts wait to be sent. */
  outboxPath: string;
  /** Where the phone that approves sends is saved. */
  phonePath: string;
  /** Where people whom agents can text without approval are saved. */
  allowedRecipientsPath: string;
}

function positive(
  env: NodeJS.ProcessEnv,
  name: string,
  defaultValue: number,
): number {
  const value = Number(env[name] || defaultValue);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number`);
  }
  return value;
}

function whole(
  env: NodeJS.ProcessEnv,
  name: string,
  defaultValue: number,
  max: number,
): number {
  const value = Number(env[name] || defaultValue);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be a whole number from 1 to ${max}`);
  }
  return value;
}

/** Reads "15", or a range such as "10-20". */
function range(
  env: NodeJS.ProcessEnv,
  name: string,
  defaultValue: string,
): [number, number] {
  const match = /^(\d{1,4})(?:-(\d{1,4}))?$/.exec(env[name] || defaultValue);
  const shortest = Number(match?.[1]);
  const longest = Number(match?.[2] ?? match?.[1]);
  if (!match || shortest < 1 || longest < shortest) {
    throw new Error(`${name} must be seconds, such as 15 or 10-20`);
  }
  return [shortest, longest];
}

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

export function parseHost(host: string): string {
  if (!/^(?=.{1,253}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(host)) {
    throw new LataError("The hostname must be like mac.example.com");
  }
  return host.toLowerCase();
}

function approvalPage(env: NodeJS.ProcessEnv): string {
  const page = env.LATA_APPROVAL_PAGE || APPROVAL_PAGE;
  const url = URL.parse(page);
  const isSafe = url?.protocol === "https:" || url?.hostname === "localhost";
  if (!url || !isSafe || url.hash || /\s/.test(page)) {
    throw new Error("LATA_APPROVAL_PAGE must be an https address without a #");
  }
  return url.href;
}

function approvalConfig(
  env: NodeJS.ProcessEnv,
  countryCode: string,
  page: string,
): ApprovalConfig | null {
  const { LATA_NOTIFY: notify, LATA_HILO_HOST: host } = env;
  if (!notify && !host) return null;
  if (!notify || !host) {
    throw new Error("Set LATA_NOTIFY and LATA_HILO_HOST together");
  }
  let hostname: string;
  try {
    hostname = parseHost(host);
  } catch {
    throw new Error("LATA_HILO_HOST must be a hostname, without https://");
  }
  let handle: string;
  try {
    handle = parseRecipient(notify, countryCode);
  } catch {
    throw new Error("LATA_NOTIFY must be your own phone number or email");
  }
  return { notify: handle, host: hostname, page };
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
  const allowChats = list(env.LATA_ALLOW_CHATS);
  const allowAllChats = allowChats.some(
    (entry) => entry.toLowerCase() === "all",
  );
  const unknownSenders = env.LATA_UNKNOWN_SENDERS || "withhold";
  if (unknownSenders !== "withhold" && unknownSenders !== "show") {
    throw new Error("LATA_UNKNOWN_SENDERS must be withhold or show");
  }
  const send = env.LATA_SEND || "off";
  if (send !== "on" && send !== "off") {
    throw new Error("LATA_SEND must be on or off");
  }
  const settings = join(library, "Application Support", "lata");
  const ownChatDb = join(library, "Messages", "chat.db");
  const chatDbPath = env.LATA_CHAT_DB || ownChatDb;
  const isOwnChatDb = resolve(chatDbPath) === ownChatDb;
  // A server with another database must not add to the outbox that a real one
  // sends from.
  const ownOutbox = join(settings, "outbox.db");
  const outboxPath =
    env.LATA_OUTBOX_FILE || (isOwnChatDb ? ownOutbox : `${chatDbPath}.outbox`);
  if (!isOwnChatDb && resolve(outboxPath) === ownOutbox) {
    throw new Error(
      "LATA_OUTBOX_FILE must be a separate file when LATA_CHAT_DB is set",
    );
  }
  const ownPhone = join(settings, "phone.json");
  const phonePath =
    env.LATA_PHONE_FILE || (isOwnChatDb ? ownPhone : `${chatDbPath}.phone`);
  if (!isOwnChatDb && resolve(phonePath) === ownPhone) {
    throw new Error(
      "LATA_PHONE_FILE must be a separate file when LATA_CHAT_DB is set",
    );
  }
  const page = approvalPage(env);
  return {
    chatDbPath,
    isOwnChatDb,
    addressBookDir:
      env.LATA_ADDRESS_BOOK_DIR ||
      join(library, "Application Support", "AddressBook"),
    defaultCountryCode,
    allowChats: allowAllChats ? [] : allowChats,
    allowAllChats,
    denyChats: list(env.LATA_DENY_CHATS),
    filtersPath: env.LATA_FILTERS_FILE || join(settings, "filters.json"),
    allowedSendersPath:
      env.LATA_ALLOWED_SENDERS_FILE || join(settings, "allowed-senders.json"),
    showUnknownSenders: unknownSenders === "show",
    exportDir: env.LATA_EXPORT_DIR || null,
    exportStatePath:
      env.LATA_EXPORT_STATE_FILE || join(settings, "export-state.json"),
    exportRetentionHours: positive(env, "LATA_EXPORT_RETENTION_HOURS", 24),
    remoteHistoryDays: whole(env, "LATA_REMOTE_HISTORY_DAYS", 7, 36_500),
    remoteCallsPerHour: whole(env, "LATA_REMOTE_CALLS_PER_HOUR", 120, 100_000),
    sendEnabled: send === "on",
    sendReplyDays: whole(env, "LATA_SEND_REPLY_DAYS", 7, 365),
    sendGapSeconds: range(env, "LATA_SEND_GAP_SECONDS", "10-20"),
    sendPerHour: whole(env, "LATA_SEND_PER_HOUR", 10, 1000),
    sendBatchSize: whole(env, "LATA_SEND_BATCH_SIZE", 100, 1000),
    sendPauseAfter: whole(env, "LATA_SEND_PAUSE_AFTER", 3, 1000),
    approval: approvalConfig(env, defaultCountryCode, page),
    approvalPage: page,
    outboxPath,
    phonePath,
    allowedRecipientsPath:
      env.LATA_ALLOWED_RECIPIENTS_FILE ||
      join(settings, "allowed-recipients.json"),
  };
}
