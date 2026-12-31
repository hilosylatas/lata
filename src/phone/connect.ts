import { randomInt } from "node:crypto";
import { LataError } from "../errors.ts";
import type { PushResult, SendPush } from "./push.ts";
import type { PendingPhone, Phone, PhoneStore } from "./store.ts";

// Finds out which phone the user is holding. Anyone who sees the QR code can use
// it, so each phone that does gets a code of its own, and the user types the one
// that their phone shows. The codes are only in the memory of the command that
// the user started. If it stops, no phone can be connected.

const CODE_DIGITS = 6;
const MAX_WRONG = 3;
/** Asking again costs hilo nothing, and would fill the phone's screen. */
const MAX_SENT = 5;

interface Candidate {
  phone: Phone;
  code: string;
  /** How often it had asked when the code was last sent. */
  asked: number;
  /** How many may have arrived. */
  sent: number;
}

export interface SentCode {
  /** Another phone used the QR code before this one. */
  isAnother: boolean;
  /** "too_often" means that this phone gets no more, only the code it has. */
  result: Promise<PushResult | "too_often">;
}

export type Entered =
  | { result: "connected"; phone: Phone }
  /** Not a code at all, so it doesn't count. */
  | { result: "unreadable" }
  | { result: "wrong"; left: number }
  | { result: "too_many" }
  | { result: "too_late" };

const identity = ({ subscription, credential }: Phone) =>
  JSON.stringify([subscription, credential]);

/**
 * It names the passkey, because hilo's front end could have put another in its
 * place if someone saw the QR code. The app shows the code only if it is its own.
 */
const codeMessage = (
  { id, credential }: Phone,
  code: string,
  language: string,
) => ({ code, pairing: id, passkey: credential, language });

export class Connecting {
  readonly #phones: PhoneStore;
  readonly #id: string;
  readonly #push: SendPush;
  readonly #language: string;
  readonly #candidates = new Map<string, Candidate>();
  #wrong = 0;
  #isStopped = false;
  /** One whose address is gone, until that is saved. */
  #gone: Phone | null = null;

  constructor(
    phones: PhoneStore,
    { id }: Pick<PendingPhone, "id">,
    push: SendPush,
    language: string,
  ) {
    this.#phones = phones;
    this.#id = id;
    this.#push = push;
    this.#language = language;
  }

  isWaiting(): boolean {
    return !this.#isStopped && this.#phones.pending()?.id === this.#id;
  }

  /** Sends a code to each phone that asked for one since the last time. */
  sendCodes(): SentCode[] {
    this.#saveGone();
    const pending = this.#phones.pending();
    if (this.#isStopped || pending?.id !== this.#id) return [];
    const sent: SentCode[] = [];
    for (const { phone, asked } of pending.candidates) {
      const key = identity(phone);
      const known = this.#candidates.get(key);
      const candidate = known ?? {
        phone,
        code: this.#newCode(),
        asked: 0,
        sent: 0,
      };
      if (asked <= candidate.asked) continue;
      candidate.asked = asked;
      this.#candidates.set(key, candidate);
      sent.push({
        isAnother: !known && this.#candidates.size > 1,
        result: this.#send(candidate),
      });
    }
    return sent;
  }

  async #send(candidate: Candidate): Promise<PushResult | "too_often"> {
    if (candidate.sent >= MAX_SENT) return "too_often";
    const { phone, code } = candidate;
    candidate.sent += 1;
    const result = await this.#push(
      phone,
      codeMessage(phone, code, this.#language),
    );
    if (result === "failed" || result === "gone") candidate.sent -= 1;
    if (result === "gone") {
      this.#gone = phone;
      this.#saveGone();
    }
    return result;
  }

  /** Otherwise the next QR code would have the same key. Tries until it can. */
  #saveGone(): void {
    if (!this.#gone) return;
    try {
      this.#phones.candidateGone(this.#gone);
      this.#gone = null;
    } catch (error) {
      if (!(error instanceof LataError)) throw error;
    }
  }

  /** Can throw if the phone file is busy. Then the user can type it again. */
  enter(text: string): Entered {
    const code = text.replace(/\s/g, "");
    if (!/^\d{6}$/.test(code)) return { result: "unreadable" };
    if (!this.isWaiting()) return { result: "too_late" };
    for (const candidate of this.#candidates.values()) {
      if (candidate.code !== code) continue;
      const phone = this.#phones.pair(candidate.phone);
      return phone ? { result: "connected", phone } : { result: "too_late" };
    }
    this.#wrong += 1;
    if (this.#wrong < MAX_WRONG) {
      return { result: "wrong", left: MAX_WRONG - this.#wrong };
    }
    this.stop();
    return { result: "too_many" };
  }

  /** Works even if the file is busy, because only this knows the codes. */
  stop(): void {
    this.#isStopped = true;
    this.#saveGone();
    try {
      this.#phones.giveUp(this.#id);
    } catch (error) {
      if (!(error instanceof LataError)) throw error;
    }
  }

  /** Two phones with the same code would leave it open which one is meant. */
  #newCode(): string {
    const codes = [...this.#candidates.values()].map(({ code }) => code);
    for (;;) {
      const code = String(randomInt(10 ** CODE_DIGITS));
      const padded = code.padStart(CODE_DIGITS, "0");
      if (!codes.includes(padded)) return padded;
    }
  }
}
