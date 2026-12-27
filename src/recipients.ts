import { z } from "zod";
import type { Config } from "./config.ts";
import { normalizeHandle } from "./contacts/normalize.ts";
import { LataError } from "./errors.ts";
import { JsonFile } from "./json-file.ts";

const MAX_RECIPIENTS = 1000;
/** Numbers with country code 1 always have 10 more digits. */
const PHONE = /^\+(?:1\d{10}|[2-9]\d{6,14})$/;
/**
 * Only what ordinary addresses use, so that one can't have hidden or lookalike
 * characters, or brackets that pass for a note from lata.
 */
const EMAIL = /^[a-z0-9._%+'-]{1,64}@[a-z0-9.-]{1,190}$/;

/** Returns a phone number or email in the form used to compare and send. */
export function parseRecipient(raw: string, countryCode: string): string {
  const handle = normalizeHandle(raw, countryCode);
  if (!PHONE.test(handle) && !EMAIL.test(handle)) {
    throw new LataError(
      "Not a valid recipient. Use a phone number with its area code, an email, or a chat_id.",
    );
  }
  return handle;
}

const recipientSchema = z.strictObject({
  recipient: z.string().min(1),
  added_at: z.string(),
});
export type AllowedRecipient = z.infer<typeof recipientSchema>;

const fileSchema = z.strictObject({
  version: z.literal(1),
  recipients: z.array(recipientSchema),
});

/**
 * People whom agents can text without asking. Only the user changes this, on
 * the Mac. It is separate from allowed senders: that an agent may read what
 * someone writes doesn't mean it may write to them.
 */
export class Recipients {
  readonly #file: JsonFile<z.infer<typeof fileSchema>>;
  readonly #countryCode: string;

  constructor(
    config: Pick<Config, "allowedRecipientsPath" | "defaultCountryCode">,
  ) {
    this.#file = new JsonFile(
      config.allowedRecipientsPath,
      fileSchema,
      { version: 1, recipients: [] },
      "allowed recipients",
    );
    this.#countryCode = config.defaultCountryCode;
  }

  list(): AllowedRecipient[] {
    return this.#file.read().recipients;
  }

  /** Whether every one of these people is on the list. */
  includesAll(handles: string[]): boolean {
    // The file may be edited by hand, so normalize what it holds.
    const allowed = new Set(
      this.list().map(({ recipient }) => this.#key(recipient)),
    );
    return handles.every((handle) => allowed.has(this.#key(handle)));
  }

  allow(raw: string): AllowedRecipient {
    const key = parseRecipient(raw, this.#countryCode);
    return this.#file.update(({ recipients }) => {
      const existing = recipients.find((r) => this.#key(r.recipient) === key);
      if (existing) {
        return { value: { version: 1, recipients }, result: existing };
      }
      if (recipients.length >= MAX_RECIPIENTS) {
        throw new LataError(
          `There are already ${MAX_RECIPIENTS} allowed recipients.`,
        );
      }
      const added = { recipient: key, added_at: new Date().toISOString() };
      return {
        value: { version: 1, recipients: [...recipients, added] },
        result: added,
      };
    });
  }

  remove(raw: string): AllowedRecipient {
    const key = this.#key(raw);
    return this.#file.update(({ recipients }) => {
      const removed = recipients.find((r) => this.#key(r.recipient) === key);
      if (!removed) {
        throw new LataError("That recipient is not on the allowed list.");
      }
      return {
        value: {
          version: 1,
          recipients: recipients.filter((entry) => entry !== removed),
        },
        result: removed,
      };
    });
  }

  #key(recipient: string): string {
    return normalizeHandle(recipient, this.#countryCode);
  }
}
