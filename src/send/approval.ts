import { createCipheriv, createHash, randomBytes } from "node:crypto";
import type { Recipient } from "./recipient.ts";

// Lets the user check a send from a phone, without trusting whatever carries
// it there. The page that shows it is served from somewhere else, and gets the
// key only through the link that lata texts to the user.

/** Changes when an older page could no longer open the link. */
const FORMAT = 1;
/** The address of a batch, and its key, as they appear in any lata's link. */
const LINK = /#\d+\/[^\s/]+\/[\w-]{43}\/[\w-]{43}/;

/** What the page shows. */
export interface ApprovalContent {
  code: string;
  expires_at: string;
  texts: { to: Recipient; text: string | null }[];
}

export interface Sealed {
  /** The hash of `sealed`, so that nothing else can take its place. */
  id: string;
  /** The IV, then the encrypted content and its tag, as Web Crypto expects. */
  sealed: Uint8Array;
  /** Only the link holds this. */
  key: string;
}

export function seal(content: ApprovalContent): Sealed {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const sealed = Buffer.concat([
    iv,
    cipher.update(JSON.stringify(content), "utf8"),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return {
    id: createHash("sha256").update(sealed).digest("base64url"),
    sealed,
    key: key.toString("base64url"),
  };
}

/** What a reply says: "c" to cancel, a code, or null if it isn't an answer. */
export function readAnswer(text: string | null): string | null {
  const answer = text?.trim().toLowerCase() ?? "";
  return /^(c|[0-9]{6})$/.test(answer) ? answer : null;
}

/** Holds nothing that an agent wrote, and no names. */
export function approvalNotice(options: {
  page: string;
  host: string;
  count: number;
  code: string;
  sealed: Sealed;
  /** The user may have been texted about another one, which is now void. */
  isReplacement: boolean;
}): string {
  const { page, host, count, code, sealed, isReplacement } = options;
  const what = count === 1 ? "a text" : `${count} texts`;
  const instead = isReplacement ? " This replaces the last request." : "";
  return `lata: an agent wants to send ${what}.${instead} Reply ${code} to approve, or c to cancel.\n${page}#${FORMAT}/${host}/${sealed.id}/${sealed.key}`;
}

const texts = (count: number) => (count === 1 ? "1 text" : `${count} texts`);

/** What lata tells the user about a reply. Each gets a number of texts. */
export const ANSWERS = {
  approved: (count: number) => `lata: approved. Sending ${texts(count)}.`,
  cancelled: (count: number) =>
    `lata: cancelled ${texts(count)}. Nothing was sent.`,
  unmatched: (count: number) =>
    count > 0
      ? "lata: that doesn't match what is waiting for approval, so nothing changed."
      : "lata: nothing is waiting for approval, so nothing changed.",
};

/** Whether a message has an approval link, which agents must not see. */
export const hasApprovalLink = (text: string | null) =>
  text !== null && LINK.test(text);
