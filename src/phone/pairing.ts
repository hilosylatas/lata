import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { z } from "zod";
import { isPushAddress } from "./push.ts";
import type { PendingPhone, Phone, PushKeys } from "./store.ts";

// A new phone gets a secret from the QR code on the Mac. hilo carries its answer,
// but can't read it or make one up. Others may see the QR code too, so the user
// also has to type the code that the phone gets next, in connect.ts.
//
// The user reads "connect". The code says "pair", because the link, the answer
// and the keys do, and the app and hilo have to agree on those.

const VALID_MS = 15 * 60 * 1000;
const IV_BYTES = 12;
const TAG_BYTES = 16;

const answerSchema = z.object({
  subscription: z.object({
    endpoint: z.string().max(2000),
    p256dh: z.string().regex(/^[\w-]{87}$/),
    auth: z.string().regex(/^[\w-]{22}$/),
  }),
  credential: z.object({
    id: z.string().regex(/^[\w-]{1,1400}$/),
    public_key: z.string().regex(/^[\w-]{1,400}$/),
  }),
});

const derive = (secret: string, purpose: string) =>
  Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(secret, "base64url"),
      "",
      `lata pairing ${purpose}`,
      32,
    ),
  );

function newPushKeys(): PushKeys {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  // It can come out shorter than 32 bytes, which a JWK doesn't allow.
  const padded = Buffer.concat([Buffer.alloc(32), ecdh.getPrivateKey()]);
  return {
    public: ecdh.getPublicKey("base64url"),
    private: padded.subarray(-32).toString("base64url"),
  };
}

/**
 * `kept` are those of the phone that this one may replace. It is often the same
 * one, and a phone can have only one push address, for one key. With the same
 * key, its address keeps working if the user stops halfway.
 */
export function newPairing(
  { page, host }: { page: string; host: string },
  now = Date.now(),
  kept: PushKeys | null = null,
): PendingPhone {
  const secret = randomBytes(32).toString("base64url");
  return {
    id: derive(secret, "id").toString("base64url"),
    secret,
    page,
    host,
    push_keys: kept ?? newPushKeys(),
    expires_at: now + VALID_MS,
    candidates: [],
  };
}

/**
 * Lets the phone disconnect itself, and nothing else. It gets this in the test
 * notification, so that a phone that is already connected has it too.
 */
export const disconnectKey = ({ secret }: Pick<Phone, "secret">) =>
  derive(secret, "disconnect").toString("base64url");

/**
 * What the QR code says. Browsers don't send the part after the "#". This is
 * version 2. An app that knows only version 1 doesn't show the code to type.
 */
export const pairingLink = ({ page, host, secret, push_keys }: PendingPhone) =>
  `${page}#pair/2/${host}/${secret}/${push_keys.public}`;

/** Null unless the phone had the secret, and what it sent can be used. */
export function readPairing(
  sealed: string,
  {
    id,
    secret,
    page,
    host,
    push_keys,
  }: Pick<PendingPhone, "id" | "secret" | "page" | "host" | "push_keys">,
  now = Date.now(),
): Phone | null {
  try {
    const bytes = Buffer.from(sealed, "base64url");
    const decipher = createDecipheriv(
      "aes-256-gcm",
      // An earlier version used "key", and connected the first phone. If one still
      // runs, it can't open this.
      derive(secret, "candidate"),
      bytes.subarray(0, IV_BYTES),
      { authTagLength: TAG_BYTES },
    );
    decipher.setAuthTag(bytes.subarray(-TAG_BYTES));
    const opened = Buffer.concat([
      decipher.update(bytes.subarray(IV_BYTES, -TAG_BYTES)),
      decipher.final(),
    ]);
    const { subscription, credential } = answerSchema.parse(
      JSON.parse(opened.toString("utf8")),
    );
    const { asymmetricKeyType, asymmetricKeyDetails } = createPublicKey({
      key: Buffer.from(credential.public_key, "base64url"),
      format: "der",
      type: "spki",
    });
    const isUsable =
      asymmetricKeyType === "ec" &&
      asymmetricKeyDetails?.namedCurve === "prime256v1" &&
      isPushAddress(subscription.endpoint);
    if (!isUsable) return null;
    return {
      id,
      secret,
      page,
      host,
      push_keys,
      subscription,
      credential,
      paired_at: now,
    };
  } catch {
    return null;
  }
}
