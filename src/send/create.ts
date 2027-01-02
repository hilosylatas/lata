import type { Config } from "../config.ts";
import { SenderRequests } from "../phone/ask-sender.ts";
import { sendPush } from "../phone/push.ts";
import { PhoneStore } from "../phone/store.ts";
import { Recipients } from "../recipients.ts";
import type { ToolContext } from "../tools/messages.ts";
import { Outbox } from "./outbox.ts";
import { SendPolicy } from "./policy.ts";
import { SendService } from "./service.ts";

/**
 * Everything needed to manage sends and ask the user, except what controls
 * Messages.
 */
export function createSends(
  config: Config,
  context: ToolContext,
  /**
   * For requests that come through hilo, which get stricter rules. `check`
   * throws if they have no access.
   */
  {
    isRemote = false,
    check,
  }: { isRemote?: boolean; check?: () => string } = {},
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
    check,
  });
  const senderRequests = new SenderRequests({
    context,
    outbox,
    phones,
    push: sendPush,
    historyDays,
    check,
  });
  return { outbox, phones, recipients, service, senderRequests };
}
