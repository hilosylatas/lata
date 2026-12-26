import type { Config } from "../config.ts";
import { decodeChatId } from "../cursor.ts";
import {
  type Chat,
  chatByGuid,
  chatParticipants,
  directChats,
  lastUsed,
  messagesInChat,
} from "../db/queries.ts";
import { appleTimeToIso, msToAppleTime } from "../decode/timestamp.ts";
import { LataError } from "../errors.ts";
import { isNoise } from "../filters.ts";
import { parseRecipient, type Recipients } from "../recipients.ts";
import { Senders } from "../senders.ts";
import { MAX_SCAN, type ToolContext } from "../tools/messages.ts";
import { readAnswer } from "./approval.ts";
import type { Target } from "./messages-app.ts";
import { OwnAddresses } from "./own-addresses.ts";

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
  readonly #canApproveByText: boolean;
  readonly #own: OwnAddresses;

  constructor(
    config: Pick<
      Config,
      "allowedSendersPath" | "approval" | "defaultCountryCode" | "sendReplyDays"
    >,
    context: ToolContext,
    recipients: Recipients,
  ) {
    this.#context = context;
    this.#recipients = recipients;
    // Even if the user lets agents read what strangers write, a text from one
    // must not be what allows a reply.
    this.#senders = new Senders(
      { ...config, showUnknownSenders: false },
      context.contacts,
    );
    this.#replyMs = config.sendReplyDays * DAY_MS;
    this.#canApproveByText = config.approval !== null;
    this.#own = new OwnAddresses(
      context.chatDb,
      config.approval?.notify ?? null,
      config.defaultCountryCode,
    );
  }

  /** Accepts a chat_id, phone number or email. */
  target(to: string): Target {
    const { chatDb, chatFilter, defaultCountryCode } = this.#context;
    const guid = decodeChatId(to);
    if (guid !== null) {
      const chat = chatDb.read((db) => chatByGuid(db, guid));
      if (!chat || !chatFilter.allows(chat)) {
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
    if (this.#canApproveByText && this.#own.all().has(handle)) {
      throw new LataError(
        "Agents can't text the user's own number or email, because the user approves texts by replying there.",
      );
    }
    const chat = { guid: "", identifier: handle, isGroup: false };
    if (chatFilter.denies(chat)) {
      throw new LataError("The user doesn't allow texts to this recipient.");
    }
    return { kind: "person", handle };
  }

  /**
   * Refuses a text to the user that would look like the user's own answer.
   * This applies even if approving by text is off here, because another client
   * that shares the outbox can have it on.
   */
  checkNotAnswer(target: Target, text: string): void {
    if (target.kind !== "person" || readAnswer(text) === null) return;
    if (this.#own.all().has(target.handle)) {
      throw new LataError(
        "Agents can't text the user something that looks like an answer to an approval request.",
      );
    }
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

  /** Whether an agent can text them without approval. */
  isFree(target: Target): boolean {
    const { chatDb, chatFilter } = this.#context;
    return chatDb.read((db) => {
      const chats = this.#chats(db, target);
      const people =
        target.kind === "person"
          ? [target.handle]
          : chats.flatMap((chat) => chatParticipants(db, chat.rowId));
      if (people.length > 0 && this.#recipients.includesAll(people)) {
        return true;
      }
      let isKnown: ReturnType<Senders["check"]>;
      try {
        isKnown = this.#senders.check();
      } catch (error) {
        // Contacts can't be read, so nobody is known. The user can approve.
        if (error instanceof LataError) return false;
        throw error;
      }
      const since = msToAppleTime(Date.now() - this.#replyMs);
      return chats
        .filter((chat) => chatFilter.allows(chat))
        .some((chat) =>
          messagesInChat(db, chat.rowId, null, since, MAX_SCAN).some(
            (row) => !row.isFromMe && !isNoise(row) && isKnown(row.sender),
          ),
        );
    });
  }

  /**
   * Says who would get a text, for the user to check. A group's name isn't
   * enough, because several can share one and any member can change it.
   * `members` are the ones it had when the send was added.
   */
  describe(target: Target, members: string[] | null): string {
    const { chatDb, contacts } = this.#context;
    const name = (handle: string) => {
      const known = contacts.nameFor(handle);
      return known ? `${known} (${handle})` : `${handle} (not in Contacts)`;
    };
    if (target.kind === "person") return oneLine(name(target.handle));
    return chatDb.read((db) => {
      const [chat] = this.#chats(db, target);
      if (!chat) return "A group that no longer exists";
      const names = (members ?? chatParticipants(db, chat.rowId)).map(name);
      const date = appleTimeToIso(lastUsed(db, chat.rowId))?.slice(0, 10);
      const used = date ? `last used ${date}` : "never used";
      // Last and in quotes, so that it can't pass for anything else.
      const title = oneLine(chat.displayName ?? "")
        .replaceAll('"', "")
        .slice(0, 100);
      return oneLine(
        `Group of ${names.length}, ${used}. Members: ${names.join(", ")}.${title ? ` Name, set by any member: "${title}"` : ""}`,
      );
    });
  }

  #chats(db: Parameters<typeof chatByGuid>[0], target: Target): Chat[] {
    if (target.kind === "person") return directChats(db, target.handle);
    const chat = chatByGuid(db, target.guid);
    return chat ? [chat] : [];
  }
}
