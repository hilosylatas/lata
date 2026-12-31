import type { AddressBook, OwnCard } from "../contacts/address-book.ts";
import { disconnectKey } from "./pairing.ts";
import type { Phone } from "./store.ts";

/** A notification holds 4 KB, and the phone's screen less. */
const MAX_NAME = 200;
const MAX_ADDRESSES = 10;
/** As long as an email can be. */
const MAX_ADDRESS_BYTES = 254;

/**
 * Whose account the phone is connected to, which it shows in its settings. It
 * is only a label: nothing is sent or approved because of it.
 */
export function readAccount(
  contacts: AddressBook,
): OwnCard | "missing" | "unreadable" {
  try {
    const card = contacts.ownCard();
    if (!card) return "missing";
    return {
      name: card.name?.slice(0, MAX_NAME) ?? null,
      addresses: card.addresses
        .filter((address) => Buffer.byteLength(address) <= MAX_ADDRESS_BYTES)
        .slice(0, MAX_ADDRESSES),
    };
  } catch {
    return "unreadable";
  }
}

/**
 * The test notification, which also brings what the app's settings need. Without
 * an account, the app keeps the one it has, and null makes it forget that. `at`
 * comes from `nextTest`, and keeps an older one that arrives late from taking a
 * newer one's place. `connected_at` tells the app which requests came after that,
 * because the test can be much later.
 */
export const testMessage = (
  phone: Phone,
  language: string,
  account: ReturnType<typeof readAccount>,
  at: number,
) => ({
  test: true,
  at,
  host: phone.host,
  connected_at: phone.paired_at,
  language,
  disconnect: { id: phone.id, key: disconnectKey(phone) },
  ...(account === "unreadable"
    ? {}
    : { account: account === "missing" ? null : account }),
});
