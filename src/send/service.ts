import type { Config } from "../config.ts";
import { encodeChatId } from "../cursor.ts";
import { type MessageRow, messageByGuid } from "../db/queries.ts";
import { LataError } from "../errors.ts";
import type { SendPush } from "../phone/push.ts";
import type { Phone, PhoneStore } from "../phone/store.ts";
import type { ToolContext } from "../tools/messages.ts";
import {
  approvalNotice,
  approvalPush,
  cancelProof,
  resultKey,
  seal,
} from "./approval.ts";
import type { Target } from "./messages-app.ts";
import type {
  Item,
  ItemState,
  Outbox,
  Paused,
  Request,
  Waiting,
} from "./outbox.ts";
import { checkText, type SendPolicy } from "./policy.ts";
import { formatRecipient, type Recipient } from "./recipient.ts";
import { outcomeOf } from "./verify.ts";

export interface SendStatus {
  send_id: string;
  state: "waiting_for_approval" | "queued" | "sending" | "paused" | "finished";
  /** Why it is waiting or paused. */
  reason?: Waiting | Paused;
  /** What became of lata's text that asks the user for approval. */
  approval_text?: "pending" | "sent" | "unconfirmed" | "failed";
  /** Why it failed, if lata knows. */
  approval_text_problem?: Paused;
  /**
   * The same for a notification to the user's phone, which replaces the text
   * once a phone is paired. "phone_gone" is a phone that gets no more of them,
   * and "phone_unreadable" means that lata can't read which phone is paired.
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
}

function approvalText({
  notice,
}: Request): Pick<SendStatus, "approval_text" | "approval_text_problem"> {
  if (!notice) return {};
  const { state, problem } = notice;
  if (state === "queued" || state === "sending") {
    return { approval_text: "pending" };
  }
  if (state === "failed") {
    return {
      approval_text: "failed",
      ...(problem ? { approval_text_problem: problem } : {}),
    };
  }
  return { approval_text: state === "unconfirmed" ? "unconfirmed" : "sent" };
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
  readonly #config: Pick<Config, "approval" | "sendBatchSize" | "sendPerHour">;
  readonly #phones: PhoneStore;
  readonly #push: SendPush;

  constructor(options: {
    outbox: Outbox;
    policy: SendPolicy;
    context: ToolContext;
    config: Pick<Config, "approval" | "sendBatchSize" | "sendPerHour">;
    phones: PhoneStore;
    push: SendPush;
  }) {
    this.#outbox = options.outbox;
    this.#policy = options.policy;
    this.#context = options.context;
    this.#config = options.config;
    this.#phones = options.phones;
    this.#push = options.push;
  }

  submit(
    key: string,
    texts: { to: string; text: string }[],
    replaces?: string,
  ): { id: string; isNew: boolean } {
    const { sendBatchSize, sendPerHour } = this.#config;
    if (texts.length > sendBatchSize) {
      throw new LataError(`A batch can have at most ${sendBatchSize} texts.`);
    }
    const items = texts.map(({ to, text: raw }) => {
      const target = this.#policy.target(to);
      const text = checkText(raw);
      this.#policy.checkNotAnswer(target, text);
      // Before checking whether it is free, so that anyone who joins a group
      // in between counts as new.
      return { target, text, members: this.#policy.members(target) };
    });
    const recipients = new Set(items.map(({ target }) => publicId(target)));
    if (recipients.size < items.length) {
      throw new LataError("The batch has the same recipient more than once.");
    }
    return this.#outbox.add({
      key,
      items,
      isFree: items.every(({ target }) => this.#policy.isFree(target)),
      freePerHour: sendPerHour,
      replaces,
    });
  }

  status(id: string): SendStatus {
    const request = this.#refresh(this.#outbox.get(id));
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
        status.approval_text === "pending" ||
        status.approval_push === "pending";
      if (!isMoving || performance.now() >= deadline) return status;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  preview(id: string): Preview {
    const { items } = this.#outbox.get(id);
    return {
      id,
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

  /** Its file may be damaged, which must not get in the way on the Mac. */
  #phone(): Phone | null | "unreadable" {
    try {
      return this.#phones.paired();
    } catch {
      return "unreadable";
    }
  }

  /** How asking on the user's phone went. */
  #asked(request: Request): Partial<SendStatus> {
    const phone = this.#phone();
    if (phone === "unreadable") return { approval_push: "phone_unreadable" };
    return phone
      ? approvalPushState(request, phone.credential.id)
      : approvalText(request);
  }

  /** Whether the user can be asked somewhere other than on the Mac. */
  canAskOnPhone(): boolean {
    const phone = this.#phone();
    if (phone === "unreadable") return false;
    // It still replaces the texts, so there is nowhere else to ask.
    if (phone) return !phone.is_gone;
    return this.#config.approval !== null;
  }

  /**
   * Asks the user on their phone, if they have set that up: in the app on a
   * paired phone, or else by text. A paired phone gets no texts, even if the
   * notification fails. They can always approve on the Mac instead. Returns
   * false if lata has asked the user too often.
   */
  async askOnPhone(id: string): Promise<boolean> {
    const phone = this.#phone();
    // Not by text, because a paired phone replaces that. The status says why.
    if (phone === "unreadable") return true;
    if (!phone) return this.askByText(id);
    const { texts, expires_at } = this.#content(id);
    const credential = phone.credential.id;
    const started = this.#outbox.startPush(id, credential, () => {
      const sealed = seal({ credential, expires_at, texts });
      return {
        sealed,
        cancelProof: cancelProof(sealed),
        resultKey: resultKey(sealed),
      };
    });
    if (started === "too_often") return false;
    if (!started) return true;
    const { sealed, at } = started;
    const message = approvalPush(phone.host, sealed, texts.length, at);
    const result = await this.#push(phone, message);
    this.#outbox.finishPush(sealed.id, result);
    if (result === "gone") {
      try {
        this.#phones.markGone(phone.id);
      } catch {
        // Pairing again may then take two tries.
      }
    }
    return true;
  }

  #content(id: string) {
    return {
      texts: this.preview(id).texts.map(({ to, text }) => ({ to, text })),
      expires_at: new Date(this.#outbox.get(id).expiresAt).toISOString(),
    };
  }

  /** Texts the user a link to what is waiting, if they have set that up. */
  askByText(id: string): boolean {
    const { approval } = this.#config;
    if (!approval) return true;
    const { host, notify, page } = approval;
    const { texts, expires_at } = this.#content(id);
    return this.#outbox.ask(id, notify, (code, isReplacement) => {
      const sealed = seal({ code, expires_at, texts });
      const count = texts.length;
      return {
        sealed,
        text: approvalNotice({
          page,
          host,
          count,
          code,
          sealed,
          isReplacement,
        }),
      };
    });
  }

  approve(id: string): void {
    this.#outbox.approve(id);
  }

  cancel(id: string): number {
    this.#outbox.get(id);
    return this.#outbox.cancel(id);
  }

  /** Cancels everything. It must work even if Messages can't be read. */
  stop(): number {
    return this.#outbox.cancel(null);
  }

  pause(id: string): void {
    this.#outbox.get(id);
    this.#outbox.pause(id, "by_user");
  }

  resume(id: string): void {
    this.#outbox.get(id);
    this.#outbox.resume(id);
  }

  /** Messages can mark a text delivered, or failed, long after sending it. */
  #refresh(request: Request): Request {
    const items = request.items.map((item): Item => {
      if (item.guid === null || item.state === "delivered") return item;
      const guid = item.guid;
      let row: MessageRow | null;
      try {
        row = this.#context.chatDb.read((db) => messageByGuid(db, guid));
      } catch {
        // The last known result is still useful.
        return item;
      }
      const outcome = row && outcomeOf(row);
      if (!outcome || outcome === item.state) return item;
      this.#outbox.correct(item, outcome);
      return { ...item, state: outcome };
    });
    return { ...request, items };
  }
}

/**
 * Lists the texts for the user to check. Each line of a text is marked, so that
 * a text can't pass for another recipient.
 */
export function formatPreview({ texts }: Preview): string {
  return texts
    .map(({ to, text }, index) => {
      const lines = (text ?? "(deleted)").replace(/^/gm, "  | ");
      return `${index + 1}. To: ${formatRecipient(to)}\n${lines}`;
    })
    .join("\n\n");
}
