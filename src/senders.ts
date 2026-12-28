import { z } from "zod";
import type { Config } from "./config.ts";
import type { AddressBook } from "./contacts/address-book.ts";
import { isPhoneOrEmail, normalizeHandle } from "./contacts/normalize.ts";
import { LataError } from "./errors.ts";
import { JsonFile } from "./json-file.ts";

const MAX_SENDERS = 1000;
const SHORT_CODE = /^\d{3,6}$/;

const senderSchema = z.strictObject({
  sender: z.string().min(1),
  added_at: z.string(),
});
export type AllowedSender = z.infer<typeof senderSchema>;

const fileSchema = z.strictObject({
  version: z.literal(1),
  senders: z.array(senderSchema),
});

/** Returns true if the user knows this sender. Null means unidentified. */
export type SenderCheck = (sender: string | null) => boolean;

/**
 * Decides whose messages an agent may read: people in Contacts, plus senders
 * the user has allowed. Anyone can text this Mac, so this limits who can put
 * words in front of an agent.
 */
export class Senders {
  readonly #file: JsonFile<z.infer<typeof fileSchema>>;
  readonly #contacts: AddressBook;
  readonly #countryCode: string;
  readonly #showUnknown: boolean;

  constructor(
    config: Pick<
      Config,
      "allowedSendersPath" | "defaultCountryCode" | "showUnknownSenders"
    >,
    contacts: AddressBook,
  ) {
    this.#file = new JsonFile(
      config.allowedSendersPath,
      fileSchema,
      { version: 1, senders: [] },
      "allowed senders",
    );
    this.#contacts = contacts;
    this.#countryCode = config.defaultCountryCode;
    this.#showUnknown = config.showUnknownSenders;
  }

  /** Reads the current settings once, for use across a single tool call. */
  check(): SenderCheck {
    if (this.#showUnknown) return () => true;
    // Otherwise everyone would look unknown, and polls would pass them by.
    if (!this.#contacts.isAvailable()) {
      throw new LataError(
        "Cannot read all of Contacts, so known senders can't be told from unknown ones. No messages were skipped: retry with the same cursor. If this continues, check on the Mac that the app that launches lata has Full Disk Access, and that every account in Contacts works.",
      );
    }
    // The file may be edited by hand, so normalize what it holds.
    const allowed = new Set(this.list().map(({ sender }) => this.#key(sender)));
    return (sender) =>
      sender !== null &&
      (this.#contacts.has(sender) || allowed.has(this.#key(sender)));
  }

  /**
   * Whether the user knows this sender, even if unknown ones are shown. Null if
   * they aren't on the list and Contacts can't be read.
   */
  knows(sender: string): boolean | null {
    if (this.list().some((entry) => this.isSame(entry.sender, sender))) {
      return true;
    }
    return this.#contacts.isAvailable() ? this.#contacts.has(sender) : null;
  }

  list(): AllowedSender[] {
    return this.#file.read().senders;
  }

  /** Validates a sender and returns the form in which it would be saved. */
  parse(sender: string): string {
    const key = this.#key(sender);
    // Anyone can text under a name, such as a bank's, so those don't count.
    if (!isPhoneOrEmail(key) && !SHORT_CODE.test(key)) {
      throw new LataError(
        "Not a valid sender. Use a phone number with its area code, an email or a short code. For a sender that has a name instead, the user can add that name to a contact, as its phone number.",
      );
    }
    return key;
  }

  /** Whether two handles are the same number, email or short code. */
  isSame(a: string, b: string): boolean {
    return this.#key(a) === this.#key(b);
  }

  allow(sender: string): AllowedSender {
    const key = this.parse(sender);
    return this.#file.update(({ senders }) => {
      const existing = senders.find((entry) => this.#key(entry.sender) === key);
      if (existing) return { value: { version: 1, senders }, result: existing };
      if (senders.length >= MAX_SENDERS) {
        throw new LataError(
          `There are already ${MAX_SENDERS} allowed senders.`,
        );
      }
      const added = { sender: key, added_at: new Date().toISOString() };
      return {
        value: { version: 1, senders: [...senders, added] },
        result: added,
      };
    });
  }

  remove(sender: string): AllowedSender {
    const key = this.#key(sender);
    return this.#file.update(({ senders }) => {
      const removed = senders.find((entry) => this.#key(entry.sender) === key);
      if (!removed) {
        throw new LataError("That sender is not on the allowed list.");
      }
      return {
        value: {
          version: 1,
          senders: senders.filter((entry) => entry !== removed),
        },
        result: removed,
      };
    });
  }

  #key(sender: string): string {
    return normalizeHandle(sender, this.#countryCode);
  }
}
