import { z } from "zod";
import { JsonFile } from "../json-file.ts";

const base64url = z.string().regex(/^[\w-]+$/);
/** 32 bytes. */
const token = z.string().regex(/^[\w-]{43}$/);

const pushKeys = z.object({ public: base64url, private: token });

const pending = z.object({
  /** Derived from the secret, so that hilo can carry it. */
  id: token,
  /** Only the QR code holds this. */
  secret: token,
  page: z.string(),
  host: z.string(),
  push_keys: pushKeys,
  expires_at: z.number(),
});

const paired = z.object({
  /** The pairing that it came from. */
  id: token,
  /** That pairing's. Only recognizes the same phone if it asks again. */
  secret: token,
  /** The approval page, which is the only place its passkey works. */
  page: z.string(),
  host: z.string(),
  push_keys: pushKeys,
  subscription: z.object({
    endpoint: z.string(),
    p256dh: base64url,
    auth: base64url,
  }),
  credential: z.object({ id: base64url, public_key: base64url }),
  paired_at: z.number(),
  /** The push service said that its address no longer works. */
  is_gone: z.boolean().optional(),
});

const schema = z.object({
  pending: pending.nullable(),
  paired: paired.nullable(),
  /** The stamp of the last test. It outlives the phone, which may come back. */
  tested_at: z.number().optional(),
});

export type PushKeys = z.infer<typeof pushKeys>;
export type PendingPhone = z.infer<typeof pending>;
export type Phone = z.infer<typeof paired>;
type PhoneFile = z.infer<typeof schema>;

/** The phone that can approve sends and allow senders. There is at most one. */
export class PhoneStore {
  readonly #file: JsonFile<PhoneFile>;

  constructor(path: string) {
    const empty = { pending: null, paired: null };
    this.#file = new JsonFile<PhoneFile>(path, schema, empty, "phone");
  }

  paired(): Phone | null {
    return this.#file.read().paired;
  }

  /** The pairing that is waiting for a phone, unless it is too late. */
  pending(now = Date.now()): PendingPhone | null {
    const { pending } = this.#file.read();
    return pending && pending.expires_at > now ? pending : null;
  }

  /** Any phone already paired keeps working until this one is. */
  expect(pending: PendingPhone): void {
    this.#file.update((value) => ({
      value: { ...value, pending },
      result: undefined,
    }));
  }

  /** Stops waiting for a phone, if this is still the one. */
  giveUp(id: string): void {
    this.#file.update((value) => ({
      value: value.pending?.id === id ? { ...value, pending: null } : value,
      result: undefined,
    }));
  }

  /** Replaces any other phone. False if the pairing was used or is too old. */
  pair(phone: Phone, now = Date.now()): boolean {
    return this.#file.update((value) => {
      const { pending } = value;
      const isExpected = pending?.id === phone.id && pending.expires_at > now;
      return isExpected
        ? { value: { ...value, pending: null, paired: phone }, result: true }
        : { value, result: false };
    });
  }

  /**
   * When the next test is sent, for the phone to tell which is newer. Always
   * later than the one before, even if the clock was set back.
   */
  nextTest(now = Date.now()): number {
    return this.#file.update((value) => {
      const at = Math.max(now, (value.tested_at ?? 0) + 1);
      return { value: { ...value, tested_at: at }, result: at };
    });
  }

  markGone(id: string): void {
    this.#file.update((value) => ({
      value:
        value.paired?.id === id
          ? { ...value, paired: { ...value.paired, is_gone: true } }
          : value,
      result: undefined,
    }));
  }

  /** Only this phone, because another may have taken its place. */
  disconnect(id: string): boolean {
    return this.#file.update((value) =>
      value.paired?.id === id
        ? { value: { ...value, paired: null }, result: true }
        : { value, result: false },
    );
  }

  /** Returns whether there was one. */
  remove(): boolean {
    return this.#file.update((value) => ({
      value: { ...value, pending: null, paired: null },
      result: value.paired !== null,
    }));
  }
}
