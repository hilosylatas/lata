import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { ChatDb } from "../db/connection.ts";
import type { Recipients } from "../recipients.ts";
import type { Target } from "../send/messages-app.ts";
import type { Outbox } from "../send/outbox.ts";
import { countProgress, type Progress } from "../send/progress.ts";
import { currentStates } from "../send/verify.ts";
import type { Senders } from "../senders.ts";
import { disconnectKey, pairingResultKey, readPairing } from "./pairing.ts";
import { allowChallenge, isApprovedBy } from "./passkey.ts";
import type { StoppedSends } from "./stopped.ts";
import type { Phone, PhoneStore } from "./store.ts";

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
  senders: Senders;
  recipients: Recipients;
  /** Knows what became of each text, also after lata stopped watching it. */
  chatDb: ChatDb;
  stopped: StoppedSends;
}

function isSame(a: string, b: string): boolean {
  const [left, right] = [Buffer.from(a), Buffer.from(b)];
  return left.length === right.length && timingSafeEqual(left, right);
}

/** The recipient couldn't be saved, so nothing was approved. */
class NotSaved extends Error {}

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

/**
 * The phone removes itself, which takes no passkey because it only takes power
 * away. It works like cancelling a batch, and has the same result, because hilo
 * passes on only those.
 */
function takeDisconnect(
  phones: PhoneStore,
  phone: Phone,
  proof: string,
): AnswerResult {
  const key = disconnectKey(phone);
  if (!isSame(proof, prove(key, "cancel"))) return { result: "refused" };
  if (!phones.disconnect(phone.id)) return { result: "gone" };
  return {
    result: "cancelled",
    count: 1,
    proof: prove(prove(key, "result"), "cancelled 1"),
  };
}

/**
 * About a sender that an agent asked to allow. The same results as for a batch,
 * because hilo passes on only those.
 */
function takeSenderAnswer(
  { outbox, phones, senders }: Pick<Sources, "outbox" | "phones" | "senders">,
  id: string,
  answer: Exclude<z.infer<typeof schema>, { action: "pair" }>,
): AnswerResult {
  const request = outbox.pushedSender(id);
  const phone = phones.paired();
  if (!request || phone?.credential.id !== request.phone) {
    return { result: "gone" };
  }
  const { action } = answer;
  const isUser =
    action === "cancel"
      ? isSame(answer.proof, request.cancelProof)
      : isApprovedBy(phone, id, answer);
  if (!isUser) return { result: "refused" };
  // Checks again that it is still waiting, because all this took time.
  const isDone = outbox.answerSender(id, action, (sender) => {
    senders.allow(sender);
  });
  if (!isDone) return { result: "gone" };
  const result = action === "cancel" ? "cancelled" : "approved";
  const proof = prove(request.resultKey, `${result} 1`);
  return { result, count: 1, proof };
}

/** How sending goes, for the phone that approved it. Changes nothing. */
export function tellProgress(
  {
    outbox,
    phones,
    chatDb,
    stopped,
  }: Pick<Sources, "outbox" | "phones" | "chatDb" | "stopped">,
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

/**
 * `id` is that of an encrypted batch or sender, or of a pairing, which is also
 * that of the phone it connected.
 */
export function takeAnswer(
  sources: Pick<Sources, "outbox" | "phones" | "senders" | "recipients">,
  id: string,
  text: string,
  /** The result alone looks like a request that was cancelled. */
  onDisconnect: () => void = () => {},
): AnswerResult {
  const { outbox, phones, recipients } = sources;
  const answer = parse(schema, text);
  if (!answer) return { result: "refused" };
  if (answer.action === "pair") return takePairing(phones, id, answer.sealed);
  const connected = phones.paired();
  if (answer.action === "cancel" && connected?.id === id) {
    const result = takeDisconnect(phones, connected, answer.proof);
    if (result.result === "cancelled") onDisconnect();
    return result;
  }
  const batch = outbox.pushed(id);
  if (!batch) return takeSenderAnswer(sources, id, answer);
  // A phone that was removed or replaced can't even cancel.
  const phone = phones.paired();
  if (phone?.credential.id !== batch.phone) return { result: "gone" };
  const finish = (
    result: "approved" | "cancelled",
    count: number | null,
    isAllowed = false,
  ): AnswerResult => {
    if (count === null) return { result: "gone" };
    // Which answer arrived first is only certain here, so the proof says whether
    // the recipient was allowed. hilo passes it on without reading it.
    const proof = prove(
      batch.resultKey,
      `${result} ${count}${isAllowed ? " allowed" : ""}`,
    );
    return { result, count, proof };
  };
  if (answer.action === "cancel") {
    if (!isSame(answer.proof, batch.cancelProof)) return { result: "refused" };
    return finish("cancelled", outbox.answerPush(id, "cancel"));
  }
  // The signature itself says whether the user also allowed the recipient, so
  // hilo can't add that, or leave it out.
  const allows =
    batch.offersAllow && isApprovedBy(phone, allowChallenge(id), answer);
  if (!allows && !isApprovedBy(phone, id, answer)) {
    return { result: "refused" };
  }
  const allow = (target: Target) => {
    try {
      if (target.kind === "group") recipients.allowGroup(target.guid);
      else recipients.allow(target.handle);
    } catch {
      throw new NotSaved();
    }
  };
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
  try {
    const count = outbox.answerPush(
      id,
      "approve",
      isTold,
      allows ? allow : null,
    );
    return finish("approved", count, allows);
  } catch (error) {
    // Not "try again", because the user has to approve without allowing.
    if (error instanceof NotSaved) return { result: "refused" };
    throw error;
  }
}
