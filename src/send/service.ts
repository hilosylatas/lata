import type { Config } from "../config.ts";
import { decodeChatId, encodeChatId } from "../cursor.ts";
import { LataError } from "../errors.ts";
import type { Texts } from "../i18n.ts";
import { notify, readPhone } from "../phone/notify.ts";
import type { SendPush } from "../phone/push.ts";
import type { PhoneStore } from "../phone/store.ts";
import type { ToolContext } from "../tools/messages.ts";
import { approvalPush, cancelProof, resultKey, seal } from "./approval.ts";
import type { Target } from "./messages-app.ts";
import {
  CANNOT_REPLY,
  callFingerprint,
  type Item,
  type ItemState,
  NO_SUCH_SEND,
  type Outbox,
  type Paused,
  type Request,
  type Unanswered,
  type Waiting,
} from "./outbox.ts";
import { checkText, type SendPolicy } from "./policy.ts";
import { formatRecipient, type Recipient } from "./recipient.ts";
import { currentStates } from "./verify.ts";

export interface SendStatus {
  send_id: string;
  state: "waiting_for_approval" | "queued" | "sending" | "paused" | "finished";
  /** Why it is waiting or paused. */
  reason?: Waiting | Paused;
  /**
   * What became of the notification to the user's phone. "phone_gone" is a phone
   * that gets no more of them, and "phone_unreadable" means that lata can't read
   * which phone is paired.
   */
  approval_push?:
    | "pending"
    | "sent"
    | "unconfirmed"
    | "failed"
    | "phone_gone"
    | "phone_unreadable";
  /** How many texts are in each state. */
  counts: Partial<Record<ItemState, number>>;
  texts: { to: string; state: ItemState; service?: string }[];
}

/** What the user is asked to approve. */
export interface Preview {
  id: string;
  texts: { to: Recipient; text: string | null; state: ItemState }[];
  /** How many more texts approving allows. Null if only these. */
  also_allows: number | null;
}

/** One to a phone that was replaced since doesn't count. */
function approvalPushState(
  { push }: Request,
  phone: string,
): Pick<SendStatus, "approval_push"> {
  if (push?.phone !== phone) return {};
  const { state } = push;
  if (state === "sending") return { approval_push: "pending" };
  return { approval_push: state === "gone" ? "phone_gone" : state };
}

const publicId = (target: Target) =>
  target.kind === "group" ? encodeChatId(target.guid) : target.handle;

/** What the tools and the command on the Mac can do with sends. */
export class SendService {
  readonly #outbox: Outbox;
  readonly #policy: SendPolicy;
  readonly #context: ToolContext;
  readonly #config: Pick<Config, "sendBatchSize" | "sendPerHour">;
  readonly #phones: PhoneStore;
  readonly #push: SendPush;
  readonly #isRemote: boolean;
  readonly #check: (() => string) | undefined;

  constructor(options: {
    outbox: Outbox;
    policy: SendPolicy;
    context: ToolContext;
    config: Pick<Config, "sendBatchSize" | "sendPerHour">;
    phones: PhoneStore;
    push: SendPush;
    /** Serves only requests that came through hilo, and marks new ones so. */
    isRemote?: boolean;
    /** Throws if nothing may be added now. */
    check?: (() => string) | undefined;
  }) {
    this.#outbox = options.outbox;
    this.#policy = options.policy;
    this.#context = options.context;
    this.#config = options.config;
    this.#phones = options.phones;
    this.#push = options.push;
    this.#isRemote = options.isRemote ?? false;
    this.#check = options.check;
  }

  /** Someone remote can't tell a request from the Mac from one that is missing. */
  #get(id: string): Request {
    if (this.#isRemote && !this.#outbox.isRemote(id)) {
      throw new LataError(NO_SUCH_SEND);
    }
    return this.#outbox.get(id);
  }

  /** Starts or continues conversations. Free only if all are allowed. */
  submit(
    key: string,
    texts: { to: string; text: string }[],
    replaces?: string,
  ): { id: string; isNew: boolean } {
    const { sendBatchSize } = this.#config;
    if (texts.length > sendBatchSize) {
      throw new LataError(`A batch can have at most ${sendBatchSize} texts.`);
    }
    return this.#add(key, texts, replaces, (targets) => ({
      isFree: targets.every((target) => this.#policy.isAllowed(target)),
      answers: null,
    }));
  }

  /** Answers the latest text in a chat, without approval, or refuses to. */
  reply(
    key: string,
    chatId: string,
    text: string,
    replaces?: string,
  ): { id: string; isNew: boolean } {
    if (decodeChatId(chatId) === null) {
      throw new LataError(
        "Not a chat_id. Pass one from list_messages_since, or use send_message.",
      );
    }
    return this.#add(key, [{ to: chatId, text }], replaces, ([target]) => {
      if (target && this.#policy.isAllowed(target)) {
        return { isFree: true, answers: null };
      }
      const answers = target ? this.#policy.unanswered(target) : null;
      if (answers === null) throw new LataError(CANNOT_REPLY);
      return { isFree: true, answers };
    });
  }

  #add(
    key: string,
    texts: { to: string; text: string }[],
    replaces: string | undefined,
    check: (targets: Target[]) => {
      isFree: boolean;
      answers: Unanswered | null;
    },
  ): { id: string; isNew: boolean } {
    // Before looking at anything that may have changed since the first call.
    const fingerprint = callFingerprint(texts);
    const existing = this.#outbox.find(key, fingerprint, this.#isRemote);
    if (existing !== null) return { id: existing, isNew: false };
    const items = texts.map(({ to, text: raw }) => {
      const target = this.#policy.target(to);
      const text = checkText(raw);
      // Before checking whether it is free, so that anyone who joins a group
      // in between counts as new.
      return { target, text, members: this.#policy.members(target) };
    });
    const targets = items.map(({ target }) => target);
    if (new Set(targets.map(publicId)).size < items.length) {
      throw new LataError("The batch has the same recipient more than once.");
    }
    return this.#outbox.add({
      key,
      fingerprint,
      items,
      ...check(targets),
      freePerHour: this.#config.sendPerHour,
      replaces,
      isRemote: this.#isRemote,
      check: this.#check,
    });
  }

  status(id: string): SendStatus {
    const request = this.#refresh(this.#get(id));
    const counts: SendStatus["counts"] = {};
    for (const { state } of request.items) {
      counts[state] = (counts[state] ?? 0) + 1;
    }
    const reason = request.waiting ?? request.paused;
    let state: SendStatus["state"] = "finished";
    if (counts.queued && request.waiting) state = "waiting_for_approval";
    else if (counts.queued && request.paused) state = "paused";
    else if (counts.sending) state = "sending";
    else if (counts.queued) state = "queued";
    const asked = state === "waiting_for_approval" ? this.#asked(request) : {};
    return {
      send_id: id,
      state,
      ...(counts.queued && reason ? { reason } : {}),
      ...asked,
      counts,
      texts: request.items.map(({ target, state, service }) => ({
        to: publicId(target),
        state,
        ...(service ? { service } : {}),
      })),
    };
  }

  /** Waits until everything has a result, or can't continue by itself. */
  async wait(id: string, ms: number): Promise<SendStatus> {
    const deadline = performance.now() + ms;
    for (;;) {
      const status = this.status(id);
      const isMoving =
        status.state === "queued" ||
        status.state === "sending" ||
        status.approval_push === "pending";
      if (!isMoving || performance.now() >= deadline) return status;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  preview(id: string): Preview {
    const { items, alsoAllows } = this.#get(id);
    return {
      id,
      also_allows: alsoAllows,
      texts: items.map(({ target, text, state, members }) => ({
        to: this.#policy.describe(target, members),
        text,
        state,
      })),
    };
  }

  open(): SendStatus[] {
    return this.#outbox.open().map(({ id }) => this.status(id));
  }

  /** How asking on the user's phone went. */
  #asked(request: Request): Partial<SendStatus> {
    const phone = readPhone(this.#phones);
    if (phone === "unreadable") return { approval_push: "phone_unreadable" };
    return phone ? approvalPushState(request, phone.credential.id) : {};
  }

  /** Whether the user can be asked somewhere other than on the Mac. */
  canAskOnPhone(): boolean {
    const phone = readPhone(this.#phones);
    return phone !== null && phone !== "unreadable" && !phone.is_gone;
  }

  /**
   * Asks the user in the app on their phone, if one is paired. They can always
   * approve on the Mac instead. Returns false if lata has asked too often.
   */
  async askOnPhone(id: string): Promise<boolean> {
    const phone = readPhone(this.#phones);
    // The status says why.
    if (!phone || phone === "unreadable") return true;
    const content = this.#content(id);
    const { texts } = content;
    const credential = phone.credential.id;
    const started = this.#outbox.startPush(id, credential, () => {
      const sealed = seal({ credential, ...content });
      return {
        sealed,
        cancelProof: cancelProof(sealed),
        resultKey: resultKey(sealed),
        offersAllow: content.offers_allow === true,
      };
    });
    if (started === "too_often") return false;
    if (!started) return true;
    const { sealed, at } = started;
    const { language } = content;
    const count = texts.length;
    const message = approvalPush(phone.host, sealed, count, at, language);
    const result = await notify(this.#phones, this.#push, phone, message);
    this.#outbox.finishPush(sealed.id, result);
    return true;
  }

  #content(id: string) {
    const { texts, also_allows } = this.preview(id);
    const request = this.#get(id);
    return {
      texts: texts.map(({ to, text }) => ({ to, text })),
      ...(also_allows === null ? {} : { also_allows }),
      ...(this.#offersAllow(request) ? { offers_allow: true as const } : {}),
      language: this.#context.texts.language,
      expires_at: new Date(request.expiresAt).toISOString(),
    };
  }

  /**
   * Only for one text that waits because its recipient isn't allowed. One that
   * waits for the hourly limit would wait anyway.
   */
  #offersAllow({ items, waiting, alsoAllows }: Request): boolean {
    const [item, ...others] = items;
    return (
      item !== undefined &&
      others.length === 0 &&
      waiting === "approval" &&
      alsoAllows === null &&
      this.#policy.canOfferToAllow(item.target)
    );
  }

  approve(id: string): void {
    this.#get(id);
    this.#outbox.approve(id);
  }

  cancel(id: string): number {
    this.#get(id);
    return this.#outbox.cancel(id);
  }

  /** Cancels everything. It must work even if Messages can't be read. */
  stop(): number {
    return this.#outbox.cancel(null);
  }

  pause(id: string): void {
    this.#get(id);
    this.#outbox.pause(id, "by_user");
  }

  resume(id: string): void {
    this.#get(id);
    this.#outbox.resume(id);
  }

  /** Messages can mark a text delivered, or failed, long after sending it. */
  #refresh(request: Request): Request {
    const states = currentStates(this.#context.chatDb, request.items);
    const items = request.items.map((item, index): Item => {
      const state = states[index] ?? item.state;
      if (state === item.state) return item;
      this.#outbox.correct(item, state);
      return { ...item, state };
    });
    return { ...request, items };
  }
}

/**
 * Lists the texts for the user to check. Each line of a text is marked, so that
 * a text can't pass for another recipient.
 */
export function formatPreview(preview: Preview, texts: Texts): string {
  const { t } = texts;
  return preview.texts
    .map(({ to, text }, index) => {
      const recipient = formatRecipient(to, texts);
      const heading = t("service.previewText", {
        number: index + 1,
        recipient,
      });
      const lines = (text ?? t("service.deletedText")).replace(/^/gm, "  | ");
      return `${heading}\n${lines}`;
    })
    .join("\n\n");
}
