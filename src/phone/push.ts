import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  hkdfSync,
  randomBytes,
  sign,
} from "node:crypto";
import type { Phone, PushKeys } from "./store.ts";

// Sends notifications to the phone's push service, encrypted so that only the
// phone can read them (RFC 8291), and signed so that nobody else can send any
// (RFC 8292).

const TIMEOUT_MS = 10_000;
const RETRY_MS = 1000;
/** As long as a request can wait for approval. */
const KEEP_SECONDS = 24 * 60 * 60;
/** The service refuses a signature that is valid for more than a day. */
const SIGNED_SECONDS = 12 * 60 * 60;
const RECORD_BYTES = 4096;

/**
 * "sent" means that the push service took it, not that the phone showed it.
 * "gone" means that this phone can't get any more, until it is connected again.
 */
export type PushResult = "sent" | "failed" | "gone" | "unconfirmed";
/** Tests must never reach a real push service, so they use a fake. */
export type SendPush = (phone: Phone, message: object) => Promise<PushResult>;

/**
 * Only Apple's service, because the app is only tested on iPhones. It also
 * keeps lata from connecting to anything else.
 */
export function isPushAddress(endpoint: string): boolean {
  const url = URL.parse(endpoint);
  return (
    url?.protocol === "https:" &&
    url.hostname.endsWith(".push.apple.com") &&
    url.port === "" &&
    url.username === "" &&
    url.password === ""
  );
}

/** Whether it failed before anything could be sent, such as without Wi-Fi. */
function neverConnected(error: unknown): boolean {
  const { cause } = error as { cause?: unknown };
  // One error for each address that was tried.
  const errors = cause instanceof AggregateError ? cause.errors : [cause];
  return errors.every((each) => {
    const { syscall, code } = (each ?? {}) as NodeJS.ErrnoException;
    return (
      syscall === "getaddrinfo" ||
      syscall === "connect" ||
      code === "UND_ERR_CONNECT_TIMEOUT"
    );
  });
}

const derive = (
  secret: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array | string,
  length: number,
) => Buffer.from(hkdfSync("sha256", secret, salt, info, length));

/** The last two arguments are for tests. */
export function encryptPush(
  text: string,
  { p256dh, auth }: Pick<Phone["subscription"], "p256dh" | "auth">,
  salt: Uint8Array = randomBytes(16),
  privateKey: Uint8Array | null = null,
): Uint8Array {
  const ecdh = createECDH("prime256v1");
  if (privateKey) ecdh.setPrivateKey(privateKey);
  else ecdh.generateKeys();
  const ours = ecdh.getPublicKey();
  const theirs = Buffer.from(p256dh, "base64url");
  const shared = derive(
    ecdh.computeSecret(theirs),
    Buffer.from(auth, "base64url"),
    Buffer.concat([Buffer.from("WebPush: info\0"), theirs, ours]),
    32,
  );
  const key = derive(shared, salt, "Content-Encoding: aes128gcm\0", 16);
  const nonce = derive(shared, salt, "Content-Encoding: nonce\0", 12);
  const cipher = createCipheriv("aes-128-gcm", key, nonce);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(RECORD_BYTES);
  return Buffer.concat([
    salt,
    size,
    Buffer.from([ours.length]),
    ours,
    cipher.update(text, "utf8"),
    // Marks the end of the last record.
    cipher.update(Buffer.from([2])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

/** `contact` is public, so it must never be the user's own address. */
export function authorization(
  endpoint: string,
  keys: PushKeys,
  contact: string,
  now = Date.now(),
): string {
  const point = Buffer.from(keys.public, "base64url");
  const key = createPrivateKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      d: keys.private,
      x: point.subarray(1, 33).toString("base64url"),
      y: point.subarray(33).toString("base64url"),
    },
  });
  const claims = {
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + SIGNED_SECONDS,
    sub: contact,
  };
  const body = [{ typ: "JWT", alg: "ES256" }, claims]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".");
  const signature = sign("sha256", Buffer.from(body), {
    key,
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${body}.${signature.toString("base64url")}, k=${keys.public}`;
}

async function attempt(phone: Phone, message: object): Promise<PushResult> {
  const { subscription, push_keys, page } = phone;
  let status: number;
  try {
    const response = await fetch(subscription.endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        authorization: authorization(subscription.endpoint, push_keys, page),
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: String(KEEP_SECONDS),
        urgency: "high",
      },
      body: Buffer.from(encryptPush(JSON.stringify(message), subscription)),
    });
    status = response.status;
    await response.body?.cancel();
  } catch (error) {
    return neverConnected(error) ? "failed" : "unconfirmed";
  }
  if (status >= 200 && status < 300) return "sent";
  return status === 404 || status === 410 ? "gone" : "failed";
}

/** Unlike a text, it is safe to repeat: the second takes the first's place. */
export const sendPush: SendPush = async (phone, message) => {
  if (!isPushAddress(phone.subscription.endpoint)) return "failed";
  const first = await attempt(phone, message);
  if (first === "sent" || first === "gone") return first;
  await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  const second = await attempt(phone, message);
  // The first may have arrived, whatever became of the second.
  return second === "failed" ? first : second;
};
