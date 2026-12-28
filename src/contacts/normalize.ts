/** Longest digits-only sender we treat as a short code, not a phone number. */
const MAX_SHORT_CODE_DIGITS = 6;
/**
 * Not modifier letters (Lm). One is the Japanese long mark, which people also
 * type between the parts of a phone number.
 */
const LETTER = /[\p{Lu}\p{Ll}\p{Lt}\p{Lo}]/u;

/**
 * Reduces a phone number or email to a form that can be compared for equality.
 * Numbers become E.164-like ("+15550100123"); short codes stay as digits.
 * Some countries have 8-digit phone numbers, so only 6 or fewer count as short.
 */
export function normalizeHandle(raw: string, countryCode: string): string {
  const value = raw.trim();
  if (value.includes("@")) return value.toLowerCase();

  const withoutExtension = value.replace(
    /(\d)\s*(?:ext\.?|x|[;,#])\s*\d*$/i,
    "$1",
  );
  const digits = withoutExtension.replace(/\D/g, "");
  // Some automated senders have names, such as "AMAZON2", instead of numbers.
  // In any script, or one with a number in it could pass for that number.
  if (digits === "" || LETTER.test(withoutExtension)) {
    return value.toLowerCase();
  }
  if (withoutExtension.startsWith("+")) return `+${digits}`;
  if (digits.length <= MAX_SHORT_CODE_DIGITS) return digits;
  if (digits.startsWith("00")) return `+${digits.slice(2)}`;
  if (digits.startsWith(countryCode) && digits.length > 10) return `+${digits}`;
  return `+${countryCode}${digits.replace(/^0/, "")}`;
}

/** Numbers with country code 1 always have 10 more digits. */
const PHONE = /^\+(?:1\d{10}|[2-9]\d{6,14})$/;
/**
 * Only what ordinary addresses use, so that one can't have hidden or lookalike
 * characters, or brackets that pass for a note from lata.
 */
const EMAIL = /^[a-z0-9._%+'-]{1,64}@[a-z0-9.-]{1,190}$/;

/** Whether a normalized handle is a whole phone number, or a plain email. */
export const isPhoneOrEmail = (handle: string) =>
  PHONE.test(handle) || EMAIL.test(handle);

/** From the first digit up to the next letter, which starts a label. */
const NUMBER = /\+?[\s(]*\d(?:\P{L}|\p{Lm})*/u;

/**
 * All the forms that match something the user typed, such as in Contacts. People
 * add labels to numbers there, so a whole phone number in it counts as well as
 * the text itself. Not for a handle from Messages: a stranger can choose a name
 * that has someone else's number in it.
 */
export function normalizeEntry(raw: string, countryCode: string): string[] {
  const text = normalizeHandle(raw, countryCode);
  const found = NUMBER.exec(raw.trim());
  if (!found || text.includes("@")) return [text];
  // After a label, a short first group could belong to it, as in "Office 2 030
  // 123456". No number is better than the wrong one, which is someone else's.
  const [, first] = /^[\s(]*([1-9]\d?)(?!\d)/.exec(found[0]) ?? [];
  const isUnclear = found.index > 0 && first && first !== countryCode;
  // Such as a second number of the same kind: "Home 030 123456 (2)".
  const digits = found[0].replace(/[(（]\d{1,2}[)）]\s*$/, "");
  const number = normalizeHandle(digits, countryCode);
  return !isUnclear && number !== text && PHONE.test(number)
    ? [text, number]
    : [text];
}

/** Short codes and alphanumeric sender names, as used by automated senders. */
export function isShortCode(handle: string): boolean {
  if (handle.includes("@") || handle.startsWith("+")) return false;
  const digits = handle.replace(/\D/g, "");
  return LETTER.test(handle) || digits.length <= MAX_SHORT_CODE_DIGITS;
}
