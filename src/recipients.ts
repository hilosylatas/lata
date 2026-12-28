import { z } from "zod";
import type { Config } from "./config.ts";
import { isPhoneOrEmail, normalizeHandle } from "./contacts/normalize.ts";
import { LataError } from "./errors.ts";
import { JsonFile } from "./json-file.ts";

const MAX_RECIPIENTS = 1000;

/** Returns a phone number or email in the form used to compare and send. */
export function parseRecipient(raw: string, countryCode: string): string {
  const handle = normalizeHandle(raw, countryCode);
  if (!isPhoneOrEmail(handle)) {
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

const groupSchema = z.strictObject({
  /** The chat's GUID, because a group's name and members can change. */
  chat: z.string().min(1),
  added_at: z.string(),
});
export type AllowedGroup = z.infer<typeof groupSchema>;

const fileSchema = z.strictObject({
  version: z.literal(1),
  recipients: z.array(recipientSchema),
  groups: z.array(groupSchema).optional(),
});
type Saved = z.infer<typeof fileSchema>;

function checkRoom({ recipients, groups = [] }: Saved): void {
  if (recipients.length + groups.length >= MAX_RECIPIENTS) {
    throw new LataError(
      `There are already ${MAX_RECIPIENTS} allowed recipients.`,
    );
  }
}

/**
 * People and groups that agents can text without asking. Only the user changes
 * this, on the Mac or when approving a text on their phone. It is separate from
 * allowed senders: that an agent may read what someone writes doesn't mean it
 * may write to them.
 */
export class Recipients {
  readonly #file: JsonFile<Saved>;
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

  groups(): AllowedGroup[] {
    return this.#file.read().groups ?? [];
  }

  /** Whether the group itself is on the list, whoever is in it. */
  includesGroup(guid: string): boolean {
    return this.groups().some(({ chat }) => chat === guid);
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
    return this.#file.update((saved) => {
      const { recipients } = saved;
      const existing = recipients.find((r) => this.#key(r.recipient) === key);
      if (existing) return { value: saved, result: existing };
      checkRoom(saved);
      const added = { recipient: key, added_at: new Date().toISOString() };
      return {
        value: { ...saved, recipients: [...recipients, added] },
        result: added,
      };
    });
  }

  /** Allows texts to the group, but not to each of its members. */
  allowGroup(guid: string): void {
    this.#file.update((saved) => {
      const groups = saved.groups ?? [];
      if (groups.some(({ chat }) => chat === guid)) {
        return { value: saved, result: undefined };
      }
      checkRoom(saved);
      const added = { chat: guid, added_at: new Date().toISOString() };
      return {
        value: { ...saved, groups: [...groups, added] },
        result: undefined,
      };
    });
  }

  remove(raw: string): AllowedRecipient {
    const key = this.#key(raw);
    return this.#file.update((saved) => {
      const { recipients } = saved;
      const removed = recipients.find((r) => this.#key(r.recipient) === key);
      if (!removed) {
        throw new LataError("That recipient is not on the allowed list.");
      }
      return {
        value: {
          ...saved,
          recipients: recipients.filter((entry) => entry !== removed),
        },
        result: removed,
      };
    });
  }

  removeGroup(guid: string): void {
    this.#file.update((saved) => {
      const groups = saved.groups ?? [];
      const left = groups.filter(({ chat }) => chat !== guid);
      if (left.length === groups.length) {
        throw new LataError("That group is not on the allowed list.");
      }
      return { value: { ...saved, groups: left }, result: undefined };
    });
  }

  #key(recipient: string): string {
    return normalizeHandle(recipient, this.#countryCode);
  }
}
