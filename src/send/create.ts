import type { Config } from "../config.ts";
import { sendPush } from "../phone/push.ts";
import { PhoneStore } from "../phone/store.ts";
import { Recipients } from "../recipients.ts";
import type { ToolContext } from "../tools/messages.ts";
import { Outbox } from "./outbox.ts";
import { SendPolicy } from "./policy.ts";
import { SendService } from "./service.ts";

/** Everything needed to manage sends, except what controls Messages. */
export function createSends(
  config: Config,
  context: ToolContext,
  /** For requests that come through hilo, which get stricter rules. */
  { isRemote = false } = {},
) {
  const outbox = new Outbox(config.outboxPath);
  const recipients = new Recipients(config);
  const historyDays = isRemote ? config.remoteHistoryDays : null;
  const policy = new SendPolicy(config, context, recipients, historyDays);
  const phones = new PhoneStore(config.phonePath);
  const service = new SendService({
    outbox,
    policy,
    context,
    config,
    phones,
    push: sendPush,
    isRemote,
  });
  return { outbox, phones, service };
}
