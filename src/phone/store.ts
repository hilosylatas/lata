import { randomBytes } from "node:crypto";
import { z } from "zod";
import { JsonFile } from "../json-file.ts";

const base64url = z.string().regex(/^[\w-]+$/);
/** 32 bytes. */
const token = z.string().regex(/^[\w-]{43}$/);

const pushKeys = z.object({ public: base64url, private: token });

const paired = z.object({
  /** The pairing that it came from. */
  id: token,
  /**
   * What its key for disconnecting is made from. Not the QR code's, once the
   * phone is connected, because others may have seen that.
   */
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
  /**
   * It said so about another address for the same push key. This phone's own may
   * still work, but the next QR code needs a new key.
   */
  has_dead_key: z.boolean().optional(),
});

const pending = z.object({
  /** Derived from the secret, so that hilo can carry it. */
  id: token,
  /** Only the QR code holds this. */
  secret: token,
  page: z.string(),
  host: z.string(),
  push_keys: pushKeys,
  /** As above, for the phone that gets connected with this key. */
  has_dead_key: z.boolean().optional(),
  expires_at: z.number(),
  /** The phones that used the QR code. None can do anything yet. */
  candidates: z
    .array(
      z.object({
        phone: paired,
        /** It asks again if its code didn't arrive. */
        asked: z.number().int(),
      }),
    )
    .default([]),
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

/** So that a stranger with the QR code can't fill the file. */
const MAX_CANDIDATES = 5;

const isSamePhone = (a: Phone, b: Phone) =>
  a.credential.id === b.credential.id &&
  a.credential.public_key === b.credential.public_key &&
  a.subscription.endpoint === b.subscription.endpoint &&
  a.subscription.p256dh === b.subscription.p256dh &&
  a.subscription.auth === b.subscription.auth;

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

  /**
   * The push keys that the next QR code should have too. An address that is gone
   * stays gone, and a phone may keep it for as long as the key is the same.
   */
  keysToKeep(): PushKeys | null {
    const { paired } = this.#file.read();
    const isDead = paired?.is_gone || paired?.has_dead_key;
    return paired && !isDead ? paired.push_keys : null;
  }

  /** The pairing that is waiting for the user, unless it is too late. */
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

  /** Keeps a phone that used the QR code, until the user says which is theirs. */
  offer(phone: Phone, now = Date.now()): "waiting" | "refused" | "gone" {
    return this.#file.update((value) => {
      const { pending } = value;
      if (pending?.id !== phone.id || pending.expires_at <= now) {
        return { value, result: "gone" };
      }
      const { candidates } = pending;
      const isKnown = candidates.some((each) => isSamePhone(each.phone, phone));
      if (!isKnown && candidates.length >= MAX_CANDIDATES) {
        return { value, result: "refused" };
      }
      const next = isKnown
        ? candidates.map((each) =>
            isSamePhone(each.phone, phone)
              ? { ...each, asked: each.asked + 1 }
              : each,
          )
        : [...candidates, { phone, asked: 1 }];
      return {
        value: { ...value, pending: { ...pending, candidates: next } },
        result: "waiting",
      };
    });
  }

  /**
   * Replaces any other phone, once the user typed this one's code. From then on
   * the QR code's secret is worth nothing. Null if it is too late.
   */
  pair(candidate: Phone, now = Date.now()): Phone | null {
    return this.#file.update((value) => {
      const { pending } = value;
      if (pending?.id !== candidate.id || pending.expires_at <= now) {
        return { value, result: null };
      }
      const secret = randomBytes(32).toString("base64url");
      const { has_dead_key } = pending;
      const phone = { ...candidate, secret, paired_at: now, has_dead_key };
      return {
        value: { ...value, pending: null, paired: phone },
        result: phone,
      };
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

  /** For a phone that waits for its code, and may be the connected one too. */
  candidateGone({ push_keys, subscription }: Phone): void {
    this.#file.update((value) => {
      const { pending, paired } = value;
      const hasKey = (each: PendingPhone | Phone | null) =>
        each?.push_keys.public === push_keys.public;
      const isConnected =
        paired?.subscription.endpoint === subscription.endpoint;
      const dead = isConnected ? { is_gone: true } : { has_dead_key: true };
      return {
        value: {
          ...value,
          // Another phone can still be connected with this key.
          pending:
            pending && hasKey(pending)
              ? { ...pending, has_dead_key: true }
              : pending,
          paired: paired && hasKey(paired) ? { ...paired, ...dead } : paired,
        },
        result: undefined,
      };
    });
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
