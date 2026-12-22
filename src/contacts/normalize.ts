/** Longest digits-only sender we treat as a short code, not a phone number. */
const MAX_SHORT_CODE_DIGITS = 6;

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
  if (digits === "" || /[a-z]/i.test(withoutExtension)) {
    return value.toLowerCase();
  }
  if (withoutExtension.startsWith("+")) return `+${digits}`;
  if (digits.length <= MAX_SHORT_CODE_DIGITS) return digits;
  if (digits.startsWith("00")) return `+${digits.slice(2)}`;
  if (digits.startsWith(countryCode) && digits.length > 10) return `+${digits}`;
  return `+${countryCode}${digits.replace(/^0/, "")}`;
}

/** Short codes and alphanumeric sender names, as used by automated senders. */
export function isShortCode(handle: string): boolean {
  if (handle.includes("@") || handle.startsWith("+")) return false;
  const digits = handle.replace(/\D/g, "");
  return /[a-z]/i.test(handle) || digits.length <= MAX_SHORT_CODE_DIGITS;
}
