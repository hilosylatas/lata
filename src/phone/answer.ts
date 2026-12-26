import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Outbox } from "../send/outbox.ts";
import { pairingResultKey, readPairing } from "./pairing.ts";
import { isApprovedBy } from "./passkey.ts";
import type { PhoneStore } from "./store.ts";

// Answers from the phone come through hilo's front end, which isn't trusted. It
// can lose one, but nothing here lets it make one. A result that says something
// was done has a proof, so that it can't make that up either.

export type AnswerResult =
  | { result: "approved" | "cancelled"; count: number; proof: string }
  | { result: "paired"; proof: string }
  | { result: "refused" | "gone" };

const field = z.string().max(8192);
const schema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("approve"),
    credential: field,
    client_data: field,
    authenticator_data: field,
    signature: field,
  }),
  z.strictObject({ action: z.literal("cancel"), proof: field }),
  z.strictObject({ action: z.literal("pair"), sealed: field }),
]);

function parse(answer: string) {
  try {
    return schema.safeParse(JSON.parse(answer)).data ?? null;
  } catch {
    return null;
  }
}

function isSame(a: string, b: string): boolean {
  const [left, right] = [Buffer.from(a), Buffer.from(b)];
  return left.length === right.length && timingSafeEqual(left, right);
}

/** The app makes the same, and shows the result only if they match. */
const prove = (key: string, result: string) =>
  createHmac("sha256", Buffer.from(key, "base64url"))
    .update(result)
    .digest("base64url");

function takePairing(
  phones: PhoneStore,
  id: string,
  sealed: string,
): AnswerResult {
  const paired = (secret: string): AnswerResult => ({
    result: "paired",
    proof: prove(pairingResultKey({ secret }), "paired"),
  });
  const pending = phones.pending();
  if (pending?.id === id) {
    const phone = readPairing(sealed, pending);
    if (!phone) return { result: "refused" };
    if (phones.pair(phone)) return paired(pending.secret);
  }
  // The phone may not have heard that it worked, and tried again. Someone else
  // who saw the QR code must not be told that their phone is paired.
  const current = phones.paired();
  if (current?.id !== id) return { result: "gone" };
  const again = readPairing(sealed, current);
  const isSamePhone =
    again?.credential.id === current.credential.id &&
    again.credential.public_key === current.credential.public_key &&
    again.subscription.endpoint === current.subscription.endpoint;
  return isSamePhone ? paired(current.secret) : { result: "gone" };
}

/** `id` is that of an encrypted batch, or of a pairing. */
export function takeAnswer(
  { outbox, phones }: { outbox: Outbox; phones: PhoneStore },
  id: string,
  text: string,
): AnswerResult {
  const answer = parse(text);
  if (!answer) return { result: "refused" };
  if (answer.action === "pair") return takePairing(phones, id, answer.sealed);
  const batch = outbox.pushed(id);
  if (!batch) return { result: "gone" };
  // A phone that was removed or replaced can't even cancel.
  const phone = phones.paired();
  if (phone?.credential.id !== batch.phone) return { result: "gone" };
  const finish = (
    result: "approved" | "cancelled",
    count: number | null,
  ): AnswerResult => {
    if (count === null) return { result: "gone" };
    const proof = prove(batch.resultKey, `${result} ${count}`);
    return { result, count, proof };
  };
  if (answer.action === "cancel") {
    if (!isSame(answer.proof, batch.cancelProof)) return { result: "refused" };
    return finish("cancelled", outbox.answerPush(id, "cancel"));
  }
  if (!isApprovedBy(phone, id, answer)) return { result: "refused" };
  // Checks again that it is still waiting, because all this took time.
  return finish("approved", outbox.answerPush(id, "approve"));
}
