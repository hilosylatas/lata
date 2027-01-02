# Privacy and security

This covers lata. For the relay, sign-in and the sandbox, see [hilo's Privacy and security doc](https://github.com/hilosylatas/hilo/blob/main/docs/privacy-and-security.md). For the reasoning, see [the design](design.md#security).

## Messages as instructions

> [!WARNING]
> Every incoming text is untrusted input to an AI agent. Think about who can text you before you connect an agent that can act on what it reads.

Withholding unknown senders narrows who can try to give your agent instructions, but doesn't prevent it: numbers can be spoofed, and people forward things. Tell your agent to treat texts as data, and limit what else it can do.

## Your messages

- lata only ever reads the Messages database; it never changes it. To send, it asks the Messages app.
- It needs access to [two folders](setup.md#folder-access), for Messages and Contacts, not your whole disk.
- Message content is never logged by default.

## Sending

Sending is off by default. When it's on:

- **Agents can reply without asking you,** once after a contact or allowed sender has written. In a group, everyone gets the reply, also people you don't know.
- **A reply can leak other chats.** Someone you know, or someone using their phone, could write a text that tricks your agent into answering with what it read elsewhere. lata checks who gets a reply, not what it says. [Limit what agents can read](configuration.md#choose-chats) to what you could stand to see leaked.
- **An hourly limit** applies to texts sent without asking you, 10 by default. When it is reached, lata asks you, and approving also allows that many again. lata says so where you approve, so if you didn't expect so many texts, cancel instead.
- Everything else needs [your approval](configuration.md#send-texts), unless you [allowed the recipient](configuration.md#allow-a-recipient). That lets every agent text them about anything, up to the hourly limit, so allow only people and groups where you could live with that. In a group, that includes whoever joins later. An agent that can run commands on your Mac could approve its own texts, so don't give one that access.
- If you [approve from your phone](configuration.md#approve-from-your-phone), hilo can't read what is waiting, change it or approve it. The page that shows it could mislead you about what you approve, if someone took it over, so approve only what you expect, or host your own copy. Your passkey syncs to your other devices, and approves from those too.
- lata sends notifications to a connected phone through Apple. They are encrypted, so Apple sees when you get one, but not what it says. The test notification also holds the name, phone numbers and emails on your own card in Contacts. The app keeps them on the phone to show in its settings, until you disconnect it there or connect it to another Mac. lata makes no other connections.
- The keys for a connected phone are in a file that only your account can read. Other programs you run could read or replace it.
- The QR code alone doesn't connect a phone. Each phone that uses it shows a confirmation code of its own, and lata connects the one whose code you type on the Mac. Type only the code on your own phone, because a connected phone can approve sends, and allow senders and recipients. Someone else with the QR code can make you start again. They can also make the next QR code use a new key for notifications. If you scan that with the phone that is already connected and then stop halfway, it may not get notifications until you connect it again. The command warns you when that can happen. Agents don't see it if you text yourself the link.
- If your phone says **Your Mac connected another phone**, the other phone gets requests now and can approve them, and yours no longer can. That is expected if you connected a new phone. If you didn't, someone else's code was typed on your Mac, so [remove that phone](configuration.md#another-phone-was-connected) right away. The warning is a notification, so it can fail to arrive. `npm run phone -- status` says when the connected phone was connected.
- A phone that you connected before lata asked for this code can still be disconnected by anyone who saw its QR code, but they can't approve anything. Connect it again to prevent that.
- If someone joins a group after you were shown its members, lata doesn't send that text. It can miss someone who joined moments before, or whom Messages on the Mac doesn't know about yet.
- lata checks the Messages database after each send, but a landline or invalid number can still look sent.
- SMS and RCS texts may not be encrypted.
- macOS lets the app that launches lata control Messages. Everything that app runs can then send texts too, without these limits.
- Texts waiting to be sent are kept in a file that only your account can read, and deleted once they have a result.

## Unknown senders and sign-in codes

Messages from people who aren't in your contacts are withheld by default, which covers most sign-in codes. Agents see that they wrote, but not what.

An agent can ask you to allow a sender, but only you can do it. You see who they are, but not what they wrote, so if you're not sure, look in Messages first. Be careful with one that you didn't ask for: a text could have tricked the agent into it. Allowing also lets agents [reply](#sending) to them.

If you allow or save the sender, their codes reach the agent: a saved filter hides them only from `list_messages_since`. To hide a chat entirely, use [`LATA_DENY_CHATS`](configuration.md#choose-chats).

## Remote access

lata enforces these limits itself, so breaking into hilo's front end doesn't lift them. Remote agents get less than local ones:

- Nothing at all while [remote access is off](configuration.md#turn-remote-access-on-or-off). It is off until you turn it on, and if the file that says so is missing or damaged. Nothing that arrives through hilo can turn it on. You can still approve requests from agents on the Mac on your phone while it is off.
- Only `list_messages_since`, `get_conversation` and `allow_sender`, unless you also [let them send](configuration.md#let-cloud-agents-send). Agents can't change filters or allowed recipients. You can [allow a recipient](configuration.md#allow-a-recipient) on your phone, with your passkey.
- They can ask you to [allow a sender](configuration.md#allow-a-sender), but only someone who wrote recently in a chat that they can read. Only your phone can answer, with your passkey. The list is shared, so agents on the Mac can then read that sender too.
- Only the chats in `LATA_ALLOW_CHATS`, which must be set.
- Unknown senders are withheld even with `LATA_UNKNOWN_SENDERS=show`.
- [Limits on history and calls](configuration.md#environment-variables). Restarting resets the count of calls.

If you let them send:

- **The [rules for sending](#sending) apply,** enforced by lata. Someone who broke into hilo's front end, or a text that tricked a cloud agent, could still text people without your approval: those you allowed, and once each those you haven't answered yet, up to the hourly limit. Those texts could contain anything that cloud agents can read. Choose few chats in `LATA_ALLOW_CHATS`, and set a lower `LATA_SEND_PER_HOUR` in hilo's LaunchAgent, to reduce that.
- `LATA_ALLOW_CHATS` limits what they can read and reply to, not whom they can ask to text. `LATA_DENY_CHATS` stops both. An agent that tries to text a denied number is told that you don't allow it, so it can find out that you denied it.
- **All connected agents can send,** because lata can't tell them apart. Revoking an agent's access in hilo doesn't cancel what it already asked for. To cancel everything not sent yet, run `npm run outbox -- stop`. Turning sending off for hilo cancels what cloud agents asked for.
- **Allowed recipients are shared** with agents on the Mac, so cloud agents can text them too, even if `LATA_ALLOW_CHATS` leaves them out.
- They can't approve anything. lata never asks for your approval through hilo's agents, only on your phone or the Mac.
- They can't see, cancel or replace what an agent on the Mac wants to send, only learn that something is waiting. They can see each other's requests.
- Only one request can wait for approval at a time, and at most 5 an hour reach your phone. So a misbehaving cloud agent could get in the way of agents on the Mac. They can replace its request, and you can approve on the Mac.

If hilo finds [a certificate that your Mac didn't request](https://github.com/hilosylatas/hilo/blob/main/docs/privacy-and-security.md#checking-for-other-certificates), lata shows a warning on the Mac. hilo can't choose what it says. Someone who broke into hilo's front end could keep that warning from appearing, or show it for no reason, up to three times a day.

Each call is logged with its time, tool and message counts, without content, names or numbers. So is what became of each text that hilo's lata sends. Invalid calls are logged too, and count toward the limit. Once the limit is reached, only the first refusal is logged.

If you [approve from your phone](configuration.md#approve-from-your-phone), the page can fetch what is waiting, encrypted. A connected phone also sends your answers this way. lata approves a text, or allows a sender or recipient, only with your passkey's signature, and cancels, or disconnects the phone, only with a proof that hilo can't make. Neither counts as a call. While your approved texts go out, the app also asks how many were sent. lata allows 20 lookups, 10 answers and 30 of those questions a minute, and logs at most one line a minute about each. A phone that disconnects itself always gets a line of its own.

## Other programs on your Mac

lata doesn't listen on a socket, so other programs can't connect to it. But folder access belongs to the app that launches lata, or to Node when hilo starts it, not to lata alone. Other programs running as you may be able to use that access to read your messages. See [hilo's Privacy and security doc](https://github.com/hilosylatas/hilo/blob/main/docs/privacy-and-security.md#other-programs-on-your-mac).
