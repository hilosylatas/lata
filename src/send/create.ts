import type { Config } from "../config.ts";
import { sendPush } from "../phone/push.ts";
import { PhoneStore } from "../phone/store.ts";
import { Recipients } from "../recipients.ts";
import type { ToolContext } from "../tools/messages.ts";
import { Outbox } from "./outbox.ts";
import { SendPolicy } from "./policy.ts";
import { SendService } from "./service.ts";

/** Everything needed to manage sends, except what controls Messages. */
export function createSends(config: Config, context: ToolContext) {
  const outbox = new Outbox(config.outboxPath);
  const policy = new SendPolicy(config, context, new Recipients(config));
  const service = new SendService({
    outbox,
    policy,
    context,
    config,
    phones: new PhoneStore(config.phonePath),
    push: sendPush,
  });
  return { outbox, service };
}
