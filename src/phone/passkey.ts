import { createHash, createPublicKey, verify } from "node:crypto";
import type { Phone } from "./store.ts";

/** What the browser returns when the user approves. All base64url. */
export interface Assertion {
  credential: string;
  client_data: string;
  authenticator_data: string;
  signature: string;
}

const IS_PRESENT = 0x01;
/** By Face ID, Touch ID or the phone's passcode. */
const IS_VERIFIED = 0x04;
/** The hash of the site's name, the flags and a counter. */
const MIN_DATA_BYTES = 37;

const sha256 = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest();

/**
 * What the passkey signs instead of the batch's ID, if the user also allows the
 * recipient from now on. The app must make the same.
 */
export const allowChallenge = (batchId: string) =>
  sha256(`allow recipient ${batchId}`).toString("base64url");

/**
 * Whether the user approved exactly this, on the approval page. The challenge is
 * the batch's ID, which is the hash of what the page showed, or `allowChallenge`
 * of that.
 */
export function isApprovedBy(
  { credential, page }: Pick<Phone, "credential" | "page">,
  challenge: string,
  assertion: Assertion,
): boolean {
  try {
    if (assertion.credential !== credential.id) return false;
    const { origin, hostname } = new URL(page);
    const clientData = Buffer.from(assertion.client_data, "base64url");
    const client = JSON.parse(clientData.toString("utf8"));
    const isExpected =
      client.type === "webauthn.get" &&
      client.challenge === challenge &&
      client.origin === origin &&
      // Another site could frame the page, and cover what it shows.
      (client.crossOrigin === undefined || client.crossOrigin === false) &&
      client.topOrigin === undefined;
    if (!isExpected) return false;
    const data = Buffer.from(assertion.authenticator_data, "base64url");
    if (data.length < MIN_DATA_BYTES) return false;
    if (!data.subarray(0, 32).equals(sha256(hostname))) return false;
    const flags = data[32] ?? 0;
    if (!(flags & IS_PRESENT) || !(flags & IS_VERIFIED)) return false;
    const key = createPublicKey({
      key: Buffer.from(credential.public_key, "base64url"),
      format: "der",
      type: "spki",
    });
    return verify(
      "sha256",
      Buffer.concat([data, sha256(clientData)]),
      key,
      Buffer.from(assertion.signature, "base64url"),
    );
  } catch {
    return false;
  }
}
