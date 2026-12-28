import type { PushResult, SendPush } from "./push.ts";
import type { Phone, PhoneStore } from "./store.ts";

/** Its file may be damaged, which must not get in the way on the Mac. */
export function readPhone(phones: PhoneStore): Phone | null | "unreadable" {
  try {
    return phones.paired();
  } catch {
    return "unreadable";
  }
}

/** Sends a notification, and remembers if the phone can't get any more. */
export async function notify(
  phones: PhoneStore,
  push: SendPush,
  phone: Phone,
  message: object,
): Promise<PushResult> {
  const result = await push(phone, message);
  if (result === "gone") {
    try {
      phones.markGone(phone.id);
    } catch {
      // Pairing again may then take two tries.
    }
  }
  return result;
}
