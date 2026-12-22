import { randomUUID } from "node:crypto";
import { z } from "zod";
import { isShortCode, normalizeHandle } from "./contacts/normalize.ts";
import { LataError } from "./errors.ts";
import { JsonFile } from "./json-file.ts";

const MAX_FILTERS = 100;
const MAX_DIGITS = 20;

/** Conditions an agent can set. A message must meet all that are present. */
export const conditionsShape = {
  sender: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe("Phone number, email, or short code of the sender."),
  sender_type: z
    .enum(["short_code"])
    .optional()
    .describe(
      "short_code: automated senders with a short number or a name instead of a phone number.",
    ),
  chat_id: z
    .string()
    .min(1)
    .max(500)
    .optional()
    .describe("chat_id from list_messages_since."),
  text_contains: z
    .array(z.string().trim().min(1).max(200))
    .min(1)
    .max(50)
    .optional()
    .describe(
      "Matches if the text contains any of these phrases, ignoring case. Plain text in any language, not patterns.",
    ),
  number_length: z
    .strictObject({
      min: z.number().int().min(1).max(MAX_DIGITS),
      max: z.number().int().min(1).max(MAX_DIGITS),
    })
    .refine(({ min, max }) => min <= max, "min must not exceed max")
    .optional()
    .describe(
      "Matches if the text has a number with this many digits. 123 456 and 123-456 count as six digits.",
    ),
};

const conditionsSchema = z.strictObject(conditionsShape);
export type FilterConditions = z.infer<typeof conditionsSchema>;

const filterSchema = conditionsSchema.extend({
  id: z.string().min(1),
  note: z.string().optional(),
  created_at: z.string(),
});
export type SavedFilter = z.infer<typeof filterSchema>;

const fileSchema = z.strictObject({
  version: z.literal(1),
  filters: z.array(filterSchema),
});

export interface FilterTarget {
  /** Null for messages the user sent, which sender conditions never match. */
  sender: string | null;
  chatId: string;
  /** Null when there is no text, or the sender is unknown. */
  text: string | null;
}

const foldCase = (text: string) => text.normalize("NFKC").toLowerCase();

function hasNumber(text: string, min: number, max: number): boolean {
  for (const [number] of text.matchAll(/\p{Nd}+(?:[ -]\p{Nd}+)*/gu)) {
    const digits = [...number.replace(/[ -]/g, "")].length;
    if (digits >= min && digits <= max) return true;
  }
  return false;
}

export function matches(
  filter: FilterConditions,
  target: FilterTarget,
  countryCode: string,
): boolean {
  const { sender, chatId } = target;
  const text = target.text ?? "";
  if (filter.sender !== undefined) {
    const wanted = normalizeHandle(filter.sender, countryCode);
    if (!sender || normalizeHandle(sender, countryCode) !== wanted)
      return false;
  }
  if (filter.sender_type && !(sender && isShortCode(sender))) return false;
  if (filter.chat_id !== undefined && filter.chat_id !== chatId) return false;
  if (filter.text_contains) {
    const folded = foldCase(text);
    if (!filter.text_contains.some((p) => folded.includes(foldCase(p)))) {
      return false;
    }
  }
  if (filter.number_length) {
    const { min, max } = filter.number_length;
    if (!hasNumber(text, min, max)) return false;
  }
  return true;
}

/** Filters that agents manage through the MCP tools. */
export class SavedFilters {
  readonly #file: JsonFile<z.infer<typeof fileSchema>>;

  constructor(path: string) {
    this.#file = new JsonFile(
      path,
      fileSchema,
      { version: 1, filters: [] },
      "saved filters",
    );
  }

  list(): SavedFilter[] {
    return this.#file.read().filters;
  }

  add(conditions: FilterConditions, note?: string): SavedFilter {
    if (Object.values(conditions).every((value) => value === undefined)) {
      throw new LataError("A filter needs at least one condition.");
    }
    return this.#file.update(({ filters }) => {
      if (filters.length >= MAX_FILTERS) {
        throw new LataError(
          `There are already ${MAX_FILTERS} filters. Remove or combine some first.`,
        );
      }
      const filter: SavedFilter = {
        id: randomUUID().slice(0, 8),
        ...(note ? { note } : {}),
        ...conditions,
        created_at: new Date().toISOString(),
      };
      return {
        value: { version: 1, filters: [...filters, filter] },
        result: filter,
      };
    });
  }

  remove(id: string): SavedFilter {
    return this.#file.update(({ filters }) => {
      const removed = filters.find((filter) => filter.id === id);
      if (!removed) {
        throw new LataError("Filter not found. Use list_filters to see ids.");
      }
      return {
        value: { version: 1, filters: filters.filter((f) => f !== removed) },
        result: removed,
      };
    });
  }
}
