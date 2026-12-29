import {
  createCipheriv,
  createHash,
  createHmac,
  randomBytes,
} from "node:crypto";
import type { Texts } from "../i18n.ts";
import type { Recipient } from "./recipient.ts";

// Lets the user check a send, or a sender to allow, from a phone, without
// trusting whatever carries it there. The page that shows it is served from somewhere else, and gets the
// key only through the notification that lata sends to the user's phone.

/**
 * The address of a batch, and its key, as they appear in a link. An earlier
 * version texted those to the user. Or the secret for pairing a phone, which the
 * user may have texted to themselves.
 */
const LINK =
  /#(?:\d+\/[^\s/]+\/[\w-]{43}\/[\w-]{43}|pair\/\d+\/[^\s/]+\/[\w-]{43})/;

/**
 * What the page shows. This is format 2. An earlier version texted the user a
 * link to format 1, which had a code to reply with.
 */
export interface ApprovalContent {
  expires_at: string;
  texts: { to: Recipient; text: string | null }[];
  /** How many more texts approving allows. Left out if only these. */
  also_allows?: number;
  /** Lets the user allow the recipient from now on. Left out if they can't. */
  offers_allow?: true;
  /** What lata uses. An older page ignores it. */
  language: string;
  /** The passkey that the app must ask for. */
  credential: string;
}

/**
 * What the page shows when an agent asks to allow a sender. This is format 3.
 * It has nothing that an agent or the sender wrote.
 */
export interface SenderContent {
  kind: "sender";
  expires_at: string;
  /** A phone number, plain email or short code. */
  sender: string;
  /** How many texts they sent the user, and to groups that the user is in. */
  texts: { direct: number; groups: number; last_at: string | null };
  /** What lata uses. An older page ignores it. */
  language: string;
  credential: string;
}

export interface Sealed {
  /** The hash of `sealed`, so that nothing else can take its place. */
  id: string;
  /** The IV, then the encrypted content and its tag, as Web Crypto expects. */
  sealed: Uint8Array;
  /** Only the notification holds this. */
  key: string;
}

export function seal(content: ApprovalContent | SenderContent): Sealed {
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
 * the batch from it. It has nothing that an agent wrote.
 */
export const approvalPush = (
  host: string,
  sealed: Sealed,
  count: number,
  /** Notifications can arrive out of order. The app keeps the latest. */
  at: number,
  language: string,
) => ({
  v: 2,
  at,
  language,
  host,
  id: sealed.id,
  key: sealed.key,
  count,
});

/** The same for a sender. It doesn't say who, in case others see the screen. */
export const senderPush = (
  host: string,
  sealed: Sealed,
  at: number,
  language: string,
) => ({
  v: 3,
  at,
  language,
  host,
  id: sealed.id,
  key: sealed.key,
});

/** Tells the user, before they approve, that it allows more than what they see. */
export const alsoAllowsNote = (count: number, { t }: Texts) =>
  t("approval.alsoAllows", { count });

/** Whether a message has such a link, which agents must not see. */
export const hasApprovalLink = (text: string | null) =>
  text !== null && LINK.test(text);
