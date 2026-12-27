import {
  createCipheriv,
  createHash,
  createHmac,
  randomBytes,
} from "node:crypto";
import type { Recipient } from "./recipient.ts";

// Lets the user check a send from a phone, without trusting whatever carries
// it there. The page that shows it is served from somewhere else, and gets the
// key only through the link that lata texts to the user.

/** Changes when an older page could no longer open the link. */
const FORMAT = 1;
/**
 * The address of a batch, and its key, as they appear in any lata's link. Or
 * the secret for pairing a phone, which the user may have texted to themselves.
 */
const LINK =
  /#(?:\d+\/[^\s/]+\/[\w-]{43}\/[\w-]{43}|pair\/\d+\/[^\s/]+\/[\w-]{43})/;

interface Content {
  expires_at: string;
  texts: { to: Recipient; text: string | null }[];
  /** How many more texts approving allows. Left out if only these. */
  also_allows?: number;
}

/** What the page shows. Format 1, for a link that lata texts to the user. */
export interface ApprovalContent extends Content {
  code: string;
}

/**
 * Format 2, for a notification to a paired phone. The user approves in the app,
 * so there is no code, but the app needs to know which passkey to ask for.
 */
export interface PushContent extends Content {
  credential: string;
}

export interface Sealed {
  /** The hash of `sealed`, so that nothing else can take its place. */
  id: string;
  /** The IV, then the encrypted content and its tag, as Web Crypto expects. */
  sealed: Uint8Array;
  /** Only the link holds this. */
  key: string;
}

export function seal(content: ApprovalContent | PushContent): Sealed {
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

/**
 * Cancels a batch. Only someone with its key can make this, so hilo can't. The
 * app must do the same.
 */
export const cancelProof = ({ key }: Pick<Sealed, "key">) =>
  createHmac("sha256", Buffer.from(key, "base64url"))
    .update("cancel")
    .digest("base64url");

/**
 * Signs what lata tells the app about a batch. Derived, so that the outbox
 * doesn't hold the key that opens the batch.
 */
export const resultKey = ({ key }: Pick<Sealed, "key">) =>
  createHmac("sha256", Buffer.from(key, "base64url"))
    .update("result")
    .digest("base64url");

/**
 * What a notification holds, encrypted to the phone. The app builds the link to
 * the batch from it. Like the text, it has nothing that an agent wrote.
 */
export const approvalPush = (
  host: string,
  sealed: Sealed,
  count: number,
  /** Notifications can arrive out of order. The app keeps the latest. */
  at: number,
) => ({
  v: 2,
  at,
  host,
  id: sealed.id,
  key: sealed.key,
  count,
});

/** What a reply says: "c" to cancel, a code, or null if it isn't an answer. */
export function readAnswer(text: string | null): string | null {
  const answer = text?.trim().toLowerCase() ?? "";
  return /^(c|[0-9]{6})$/.test(answer) ? answer : null;
}

/** Tells the user, before they approve, that it allows more than what they see. */
export const alsoAllowsNote = (count: number) =>
  `Approving this also allows ${count} more ${count === 1 ? "text" : "texts"} without asking.`;

/** Holds nothing that an agent wrote, and no names. */
export function approvalNotice(options: {
  page: string;
  host: string;
  count: number;
  code: string;
  sealed: Sealed;
  /** The user may have been texted about another one, which is now void. */
  isReplacement: boolean;
  /** How many more texts approving allows. Null if only these. */
  alsoAllows: number | null;
}): string {
  const { page, host, count, code, sealed, isReplacement, alsoAllows } =
    options;
  const what = count === 1 ? "a text" : `${count} texts`;
  const instead = isReplacement ? " This replaces the last request." : "";
  const more = alsoAllows === null ? "" : ` ${alsoAllowsNote(alsoAllows)}`;
  return `lata: an agent wants to send ${what}.${instead}${more} Reply ${code} to approve, or c to cancel.\n${page}#${FORMAT}/${host}/${sealed.id}/${sealed.key}`;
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

/** Whether a message has such a link, which agents must not see. */
export const hasApprovalLink = (text: string | null) =>
  text !== null && LINK.test(text);
