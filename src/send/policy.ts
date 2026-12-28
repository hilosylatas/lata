import type { Config } from "../config.ts";
import { normalizeHandle } from "../contacts/normalize.ts";
import { decodeChatId } from "../cursor.ts";
import {
  type Chat,
  chatByGuid,
  chatParticipants,
  hasMessageSince,
  lastUsed,
  messagesInChat,
  ownAddresses,
} from "../db/queries.ts";
import { appleTimeToIso, msToAppleTime } from "../decode/timestamp.ts";
import { LataError } from "../errors.ts";
import { isNoise } from "../filters.ts";
import { parseRecipient, type Recipients } from "../recipients.ts";
import { Senders } from "../senders.ts";
import { MAX_SCAN, type ToolContext } from "../tools/messages.ts";
import { chatsOf, isAnsweredSince } from "./answered.ts";
import type { Target } from "./messages-app.ts";
import type { Unanswered } from "./outbox.ts";
import type { Person, Recipient } from "./recipient.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_TEXT = 2000;
/** Scripts that join or separate letters with an invisible character. */
const JOINED = ["Arab", "Syrc", "Mong", "Deva", "Beng", "Guru", "Gujr", "Orya"]
  .concat(["Taml", "Telu", "Knda", "Mlym", "Sinh", "Khmr", "Mymr"])
  .map((script) => `\\p{Script_Extensions=${script}}`)
  .join("");
/** The few places where an invisible character belongs. */
const NEEDED = [
  // Emoji made of several, or shown in color.
  "(?<=[\\p{Extended_Pictographic}\\p{Emoji_Modifier}\\u{FE0F}])\\u{200D}(?=\\p{Extended_Pictographic})",
  "(?<=\\p{Extended_Pictographic})[\\u{FE0E}\\u{FE0F}]",
  "(?<=[0-9#*])\\u{FE0F}(?=\\u{20E3})",
  `(?<=[${JOINED}])[\\u{200C}\\u{200D}](?=[${JOINED}])`,
  "\\n",
].join("|");
/**
 * The flags of England, Scotland and Wales: a black flag, then invisible tags
 * that spell the region. Only these exact ones are allowed.
 */
const FLAGS = ["gbeng", "gbsct", "gbwls"]
  .map((region) => {
    const tags = [...region].map((c) => 0xe0000 + c.charCodeAt(0));
    return String.fromCodePoint(0x1f3f4, ...tags, 0xe007f);
  })
  .join("|");
/**
 * Characters that show nothing, or change the order of others. They could
 * carry something past the user when approving.
 */
const HIDDEN = new RegExp(
  `(${FLAGS})|(?!${NEEDED})[\\p{C}\\p{Zl}\\p{Zp}\\p{Default_Ignorable_Code_Point}\\u{2800}\\u{FFFC}]`,
  "gu",
);

export const visible = (text: string) =>
  text.replace(HIDDEN, (_, flag?: string) => flag ?? "");
/** For names, which must not look like more than one line. */
const oneLine = (text: string) => visible(text.replace(/\s+/g, " ")).trim();

/** Returns the text as it will be sent, so that it can be found afterwards. */
export function checkText(raw: string): string {
  const text = raw.replaceAll("\r\n", "\n").trim();
  if (text === "") throw new LataError("The text is empty.");
  if (text.length > MAX_TEXT) {
    throw new LataError(`A text can have at most ${MAX_TEXT} characters.`);
  }
  if (visible(text) !== text) {
    throw new LataError("The text has hidden characters. Remove them.");
  }
  return text;
}

/** Decides who can be texted, and whether the user has to approve it. */
export class SendPolicy {
  readonly #context: ToolContext;
  readonly #recipients: Recipients;
  readonly #senders: Senders;
  readonly #replyMs: number;
  readonly #historyDays: number | null;
  readonly #config: Pick<
    Config,
    "allowGroupRecipients" | "allowUnknownRecipients"
  >;

  constructor(
    config: Pick<
      Config,
      | "allowedSendersPath"
      | "allowGroupRecipients"
      | "allowUnknownRecipients"
      | "defaultCountryCode"
      | "sendReplyDays"
    >,
    context: ToolContext,
    recipients: Recipients,
    /** How many days back the agent can read. Null if there is no limit. */
    historyDays: number | null = null,
  ) {
    this.#config = config;
    this.#context = context;
    this.#recipients = recipients;
    // Even if the user lets agents read what strangers write, a text from one
    // must not be what allows a reply.
    this.#senders = new Senders(
      { ...config, showUnknownSenders: false },
      context.contacts,
    );
    this.#replyMs = config.sendReplyDays * DAY_MS;
    this.#historyDays = historyDays;
  }

  /** Accepts a chat_id, phone number or email. */
  target(to: string): Target {
    const { chatDb, chatFilter, defaultCountryCode } = this.#context;
    const guid = decodeChatId(to);
    if (guid !== null) {
      const days = this.#historyDays;
      const chat = chatDb.read((db) => {
        const found = chatByGuid(db, guid);
        const allowed = found && chatFilter.allows(found) ? found : null;
        if (days === null) return allowed;
        // As in get_conversation: a guessed id must not reveal a quiet chat.
        const oldest = msToAppleTime(Date.now() - days * DAY_MS);
        const isRecent = hasMessageSince(db, allowed?.rowId ?? -1, oldest);
        return isRecent ? allowed : null;
      });
      if (!chat) {
        throw new LataError(
          "Chat not found. Pass a chat_id from list_messages_since.",
        );
      }
      if (chat.isGroup) return { kind: "group", guid };
      return this.#person(chat.identifier);
    }
    return this.#person(parseRecipient(to, defaultCountryCode));
  }

  #person(raw: string): Target {
    const { chatFilter, defaultCountryCode } = this.#context;
    const handle = parseRecipient(raw, defaultCountryCode);
    const chat = { guid: "", identifier: handle, isGroup: false };
    if (chatFilter.denies(chat)) {
      throw new LataError("The user doesn't allow texts to this recipient.");
    }
    return { kind: "person", handle };
  }

  /** Who is in a group now. Null for a person. */
  members(target: Target): string[] | null {
    if (target.kind === "person") return null;
    return this.#context.chatDb.read((db) =>
      this.#chats(db, target).flatMap((chat) =>
        chatParticipants(db, chat.rowId),
      ),
    );
  }

  /** Whether the user lets agents text them, or the group, at any time. */
  isAllowed(target: Target): boolean {
    if (target.kind === "person") {
      return this.#recipients.includesAll([target.handle]);
    }
    const members = this.members(target) ?? [];
    // Nobody is in a group that no longer exists.
    if (members.length === 0) return false;
    return (
      this.#recipients.includesGroup(target.guid) ||
      this.#recipients.includesAll(members)
    );
  }

  /**
   * Whether the user can choose, when approving a text on their phone, not to be
   * asked about this recipient again.
   */
  canOfferToAllow(target: Target): boolean {
    const { allowGroupRecipients, allowUnknownRecipients } = this.#config;
    const recipient = this.describe(target, null);
    if (recipient.kind === "group") return allowGroupRecipients;
    return (
      recipient.kind === "person" &&
      (recipient.name !== null || allowUnknownRecipients)
    );
  }

  /**
   * The message that a reply would answer: the latest from someone known, if it
   * is recent and the user, or an agent, hasn't written there since.
   */
  unanswered(target: Target): Unanswered | null {
    const { chatDb, chatFilter, contacts, defaultCountryCode } = this.#context;
    let isKnown: ReturnType<Senders["check"]>;
    try {
      isKnown = this.#senders.check();
    } catch (error) {
      // Contacts can't be read, so nobody is known. The user can approve.
      if (error instanceof LataError) return null;
      throw error;
    }
    // An agent mustn't answer what is too old for it to read.
    const readableMs = (this.#historyDays ?? Number.POSITIVE_INFINITY) * DAY_MS;
    const oldest = msToAppleTime(
      Date.now() - Math.min(this.#replyMs, readableMs),
    );
    const handles =
      target.kind === "person" ? contacts.samePerson(target.handle) : [];
    return chatDb.read((db) => {
      // What the user or an agent sends to the user also comes back as received.
      // It goes through every message, so only if there is something to check.
      let own: Set<string> | undefined;
      const normalize = (raw: string) =>
        normalizeHandle(raw, defaultCountryCode);
      const isOwn = (sender: string | null) => {
        own ??= new Set(ownAddresses(db).map(normalize));
        return sender !== null && own.has(normalize(sender));
      };
      const [latest] = this.#chats(db, target)
        .filter((chat) => chatFilter.allows(chat))
        .flatMap((chat) =>
          messagesInChat(db, chat.rowId, null, oldest, MAX_SCAN),
        )
        .filter(
          (row) =>
            !row.isFromMe &&
            !isNoise(row) &&
            isKnown(row.sender) &&
            !isOwn(row.sender),
        )
        .sort((a, b) => Number(b.date - a.date) || b.rowId - a.rowId);
      if (!latest) return null;
      const { guid, date, rowId } = latest;
      const message = { guid, date, rowId, handles };
      return isAnsweredSince(db, target, message, defaultCountryCode)
        ? null
        : message;
    });
  }

  /**
   * Says who would get a text, for the user to check. A group's name isn't
   * enough, because several can share one and any member can change it.
   * `members` are the ones it had when the send was added.
   */
  describe(target: Target, members: string[] | null): Recipient {
    const { chatDb, contacts } = this.#context;
    const person = (handle: string): Person => ({
      name: oneLine(contacts.nameFor(handle) ?? "") || null,
      handle: oneLine(handle),
    });
    if (target.kind === "person") {
      return { kind: "person", ...person(target.handle) };
    }
    return chatDb.read((db) => {
      const [chat] = this.#chats(db, target);
      if (!chat) return { kind: "missing_group" };
      const handles = members ?? chatParticipants(db, chat.rowId);
      const name = oneLine(chat.displayName ?? "").replaceAll('"', "");
      // Again, because this can cut an emoji in half.
      const title = oneLine(name.slice(0, 100));
      return {
        kind: "group",
        members: handles.map(person),
        last_used:
          appleTimeToIso(lastUsed(db, chat.rowId))?.slice(0, 10) ?? null,
        title: title || null,
      };
    });
  }

  #chats(db: Parameters<typeof chatsOf>[0], target: Target): Chat[] {
    return chatsOf(db, target, this.#context.defaultCountryCode);
  }
}
