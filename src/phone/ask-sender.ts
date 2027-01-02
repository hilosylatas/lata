import { senderHistory } from "../db/queries.ts";
import { appleTimeToIso, msToAppleTime } from "../decode/timestamp.ts";
import { LataError } from "../errors.ts";
import { cancelProof, resultKey, seal, senderPush } from "../send/approval.ts";
import type { AskedSender, Outbox } from "../send/outbox.ts";
import type { ToolContext } from "../tools/messages.ts";
import { notify, readPhone } from "./notify.ts";
import type { SendPush } from "./push.ts";
import type { PhoneStore } from "./store.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/** How to allow a sender without an agent. Only for one that was checked. */
export const allowOnMac = (sender: string) =>
  `run this in the lata folder on the Mac: npm run senders -- allow "${sender}"`;

/**
 * Asks the user, on their phone, to allow a sender. Everything they see comes
 * from here, and none of it from the agent that asked or from the sender.
 */
export class SenderRequests {
  readonly #context: ToolContext;
  readonly #outbox: Outbox;
  readonly #phones: PhoneStore;
  readonly #push: SendPush;
  /** Null for clients on the Mac, which can ask about anyone. */
  readonly #historyDays: number | null;
  readonly #check: (() => string) | undefined;

  constructor(options: {
    context: ToolContext;
    outbox: Outbox;
    phones: PhoneStore;
    push: SendPush;
    historyDays: number | null;
    /** Throws if the user may not be asked now. */
    check?: (() => string) | undefined;
  }) {
    this.#context = options.context;
    this.#outbox = options.outbox;
    this.#phones = options.phones;
    this.#push = options.push;
    this.#historyDays = options.historyDays;
    this.#check = options.check;
  }

  /**
   * Returns the sender in the form in which it would be saved. A remote agent
   * can ask only about someone whose texts it would see. Anyone else gets the
   * same answer, or it could find out who is in Contacts.
   */
  check(raw: string): string {
    const sender = this.#context.senders.parse(raw);
    if (this.#historyDays === null) return sender;
    const { direct, groups } = this.#history(sender, {
      oldest: msToAppleTime(Date.now() - this.#historyDays * DAY_MS),
      isIncluded: (chat) => this.#context.chatFilter.allows(chat),
    });
    if (direct + groups === 0) {
      throw new LataError(
        "The user was not asked. Use the handle of a sender listed in withheld, who sent a text recently. Reactions don't count.",
      );
    }
    return sender;
  }

  #history(
    sender: string,
    options?: Parameters<typeof senderHistory>[2],
  ): ReturnType<typeof senderHistory> {
    const { chatDb, senders } = this.#context;
    return chatDb.read((db) =>
      senderHistory(db, (handle) => senders.isSame(handle, sender), options),
    );
  }

  /**
   * Whether agents can read this sender's texts already. Null if Contacts can't
   * be read.
   */
  isKnown(sender: string): boolean | null {
    return this.#context.senders.knows(sender);
  }

  /** What the user was asked on their phone, if they were. */
  asked(sender: string): AskedSender | null {
    const phone = readPhone(this.#phones);
    const id = phone && phone !== "unreadable" ? phone.credential.id : null;
    const isRemote = this.#historyDays !== null;
    try {
      return this.#outbox.askedSender(sender, id, isRemote);
    } catch (error) {
      if (isRemote) throw error;
      // A damaged outbox must not keep the user from answering on the Mac.
      return null;
    }
  }

  canAskOnPhone(): boolean {
    const phone = readPhone(this.#phones);
    return phone !== null && phone !== "unreadable" && !phone.is_gone;
  }

  /** Throws if the user certainly wasn't asked. */
  async askOnPhone(sender: string): Promise<AskedSender> {
    const phone = readPhone(this.#phones);
    if (!phone || phone === "unreadable") {
      const why = phone
        ? "lata can't read which phone is connected"
        : "no phone is connected";
      throw new LataError(
        `The user was not asked, because ${why}. To allow the sender, they can ${allowOnMac(sender)}`,
      );
    }
    const { direct, groups, last } = this.#history(sender);
    const credential = phone.credential.id;
    const { language } = this.#context.texts;
    const started = this.#outbox.startSenderPush(
      {
        sender,
        phone: credential,
        isRemote: this.#historyDays !== null,
        isKnown: (other) => this.isKnown(other) === true,
        check: this.#check,
      },
      (expiresAt) => {
        const sealed = seal({
          kind: "sender",
          expires_at: new Date(expiresAt).toISOString(),
          sender,
          texts: {
            direct,
            groups,
            last_at: last === null ? null : appleTimeToIso(last),
          },
          language,
          credential,
        });
        return {
          sealed,
          cancelProof: cancelProof(sealed),
          resultKey: resultKey(sealed),
        };
      },
    );
    if (started === "too_often") {
      throw new LataError(
        `The user was not asked, because lata has notified their phone too often. Try again in an hour. Or they can ${allowOnMac(sender)}`,
      );
    }
    if ("answer" in started) return started;
    const { sealed, at } = started;
    const message = senderPush(phone.host, sealed, at, language);
    const push = await notify(this.#phones, this.#push, phone, message);
    this.#outbox.finishSenderPush(sealed.id, push);
    if (push === "failed" || push === "gone") {
      const why =
        push === "gone"
          ? "their phone doesn't get lata's notifications any more, and has to be connected again"
          : "lata couldn't notify their phone. Call again to have it try again";
      throw new LataError(
        `The user was not asked: ${why}. Or they can ${allowOnMac(sender)}`,
      );
    }
    return { answer: "waiting", push };
  }

  /** Only once the user has confirmed it on the Mac. */
  allow(sender: string): void {
    this.#context.senders.allow(sender);
    try {
      this.#outbox.settleSender(sender);
    } catch {
      // The phone may go on asking, but answering there does no harm.
    }
  }
}
