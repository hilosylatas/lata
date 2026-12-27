import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { ChatDb } from "../db/connection.ts";
import type { Outbox } from "../send/outbox.ts";
import { countProgress, type Progress } from "../send/progress.ts";
import { currentStates } from "../send/verify.ts";
import { pairingResultKey, readPairing } from "./pairing.ts";
import { isApprovedBy } from "./passkey.ts";
import type { StoppedSends } from "./stopped.ts";
import type { PhoneStore } from "./store.ts";

// Answers from the phone come through hilo's front end, which isn't trusted. It
// can lose one, but nothing here lets it make one. A result that says something
// was done has a proof, so that it can't make that up either.

export type AnswerResult =
  | { result: "approved" | "cancelled"; count: number; proof: string }
  | { result: "paired"; proof: string }
  | { result: "refused" | "gone" };

export type ProgressResult =
  | { result: "progress"; progress: Progress; proof: string }
  | { result: "refused" | "gone" };

const field = z.string().max(8192);
const schema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("approve"),
    credential: field,
    client_data: field,
    authenticator_data: field,
    signature: field,
    /** Shows that the app told the user what else this allows. */
    also_allows_proof: field.optional(),
  }),
  z.strictObject({ action: z.literal("cancel"), proof: field }),
  z.strictObject({ action: z.literal("pair"), sealed: field }),
]);
const questionSchema = z.strictObject({
  /** Random, so that hilo can't answer with an earlier reply. */
  nonce: z.string().regex(/^[\w-]{22}$/),
  proof: field,
});

function parse<T>(schema: z.ZodType<T>, text: string): T | null {
  try {
    return schema.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}

interface Sources {
  outbox: Outbox;
  phones: PhoneStore;
  /** Knows what became of each text, also after lata stopped watching it. */
  chatDb: ChatDb;
  stopped: StoppedSends;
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

/** How sending goes, for the phone that approved it. Changes nothing. */
export function tellProgress(
  { outbox, phones, chatDb, stopped }: Sources,
  id: string,
  text: string,
): ProgressResult {
  const question = parse(questionSchema, text);
  if (!question) return { result: "refused" };
  const { nonce, proof } = question;
  const batch = outbox.followed(id);
  if (!batch || phones.paired()?.credential.id !== batch.phone) {
    return { result: "gone" };
  }
  const { resultKey, texts, isPaused } = batch;
  if (!isSame(proof, prove(resultKey, `ask ${nonce}`))) {
    return { result: "refused" };
  }
  const known = texts.map((text) => ({
    guid: text.guid,
    state: stopped.stateOf(text),
  }));
  const progress = countProgress(currentStates(chatDb, known), isPaused);
  const { sent, failed, unclear, waiting, is_paused } = progress;
  const signed = ["progress", nonce, sent, failed, unclear, waiting, is_paused];
  return {
    result: "progress",
    progress,
    proof: prove(resultKey, signed.join(" ")),
  };
}

/** `id` is that of an encrypted batch, or of a pairing. */
export function takeAnswer(
  { outbox, phones }: Pick<Sources, "outbox" | "phones">,
  id: string,
  text: string,
): AnswerResult {
  const answer = parse(schema, text);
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
  // An older app doesn't say it, so approving there allows only these texts.
  // hilo can't make this proof. If it leaves it out, lata only asks sooner.
  const { alsoAllows, resultKey } = batch;
  const isTold =
    alsoAllows !== null &&
    answer.also_allows_proof !== undefined &&
    isSame(
      answer.also_allows_proof,
      prove(resultKey, `also allows ${alsoAllows}`),
    );
  // Checks again that it is still waiting, because all this took time.
  return finish("approved", outbox.answerPush(id, "approve", isTold));
}
