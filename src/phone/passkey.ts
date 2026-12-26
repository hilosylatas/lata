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
 * Whether the user approved exactly this batch, on the approval page. The
 * challenge is the batch's ID, which is the hash of what the page showed.
 */
export function isApprovedBy(
  { credential, page }: Pick<Phone, "credential" | "page">,
  batchId: string,
  assertion: Assertion,
): boolean {
  try {
    if (assertion.credential !== credential.id) return false;
    const { origin, hostname } = new URL(page);
    const clientData = Buffer.from(assertion.client_data, "base64url");
    const client = JSON.parse(clientData.toString("utf8"));
    const isExpected =
      client.type === "webauthn.get" &&
      client.challenge === batchId &&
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
