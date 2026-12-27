import {
  createCipheriv,
  createECDH,
  createHash,
  createHmac,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
} from "node:crypto";
import { newPairing, readPairing } from "../src/phone/pairing.ts";
import type { PhoneStore } from "../src/phone/store.ts";

// Does what the app on the user's phone does, but can be told to misbehave.

export const PAGE = "https://page.example.com/";
export const HOST = "mac.example.com";

const sha256 = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest();

export type Changes = {
  client?: Record<string, unknown>;
  site?: string;
  flags?: number;
  credential?: string;
  /** What the app sends along if it told the user what else this allows. */
  told?: string;
};

export function fakePhone() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", {
    namedCurve: "P-256",
  });
  const credential = randomBytes(20).toString("base64url");
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const details = {
    subscription: {
      endpoint: "https://web.push.apple.com/made-up",
      p256dh: ecdh.getPublicKey("base64url"),
      auth: randomBytes(16).toString("base64url"),
    },
    credential: {
      id: credential,
      public_key: publicKey
        .export({ format: "der", type: "spki" })
        .toString("base64url"),
    },
  };
  return {
    credential,
    details,
    approve(batchId: string, changes: Changes = {}): string {
      const client = Buffer.from(
        JSON.stringify({
          type: "webauthn.get",
          challenge: batchId,
          origin: new URL(PAGE).origin,
          crossOrigin: false,
          ...changes.client,
        }),
      );
      const data = Buffer.concat([
        sha256(changes.site ?? new URL(PAGE).hostname),
        Buffer.from([changes.flags ?? 0x1d]),
        Buffer.alloc(4),
      ]);
      const signed = Buffer.concat([data, sha256(client)]);
      return JSON.stringify({
        action: "approve",
        credential: changes.credential ?? credential,
        client_data: client.toString("base64url"),
        authenticator_data: data.toString("base64url"),
        signature: sign("sha256", signed, privateKey).toString("base64url"),
        ...(changes.told && { also_allows_proof: changes.told }),
      });
    },
  };
}

export const cancel = (key: string) =>
  JSON.stringify({
    action: "cancel",
    proof: createHmac("sha256", Buffer.from(key, "base64url"))
      .update("cancel")
      .digest("base64url"),
  });

const hmac = (key: Uint8Array, text: string) =>
  createHmac("sha256", key).update(text).digest();

/** What lata's proof must be for the app to show this result. */
export const batchProof = (key: string, result: string) =>
  hmac(hmac(Buffer.from(key, "base64url"), "result"), result).toString(
    "base64url",
  );

/** Asks how sending goes, as the app does. */
export const askProgress = (key: string, nonce = "n".repeat(22)) =>
  JSON.stringify({
    nonce,
    proof: batchProof(key, `ask ${nonce}`),
  });

export function pairProof(secret: string): string {
  const key = hkdfSync(
    "sha256",
    Buffer.from(secret, "base64url"),
    "",
    "lata pairing result",
    32,
  );
  return hmac(Buffer.from(key), "paired").toString("base64url");
}

export function pairAnswer(secret: string, details: unknown): string {
  const key = hkdfSync(
    "sha256",
    Buffer.from(secret, "base64url"),
    "",
    "lata pairing key",
    32,
  );
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key), iv);
  const sealed = Buffer.concat([
    iv,
    cipher.update(JSON.stringify(details)),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64url");
  return JSON.stringify({ action: "pair", sealed });
}

/** Pairs a new phone without going through hilo. */
export function pairedPhone(phones: PhoneStore) {
  const phone = fakePhone();
  const pending = newPairing({ page: PAGE, host: HOST });
  phones.expect(pending);
  const { sealed } = JSON.parse(pairAnswer(pending.secret, phone.details));
  const paired = readPairing(sealed, pending);
  if (!paired || !phones.pair(paired)) throw new Error("Not paired");
  return phone;
}
