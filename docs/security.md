# Privacy and security

This covers lata. For the relay, sign-in and the sandbox, see [hilo's Security doc](https://github.com/hilosylatas/hilo/blob/main/docs/security.md). For the reasoning, see [the design](design.md#security).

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

- **Agents can reply without asking you** in chats where a contact or allowed sender wrote recently. In a group, that includes everyone in it. A reply could contain anything the agent knows, so limit what else it can read.
- Everything else needs [your approval](configuration.md#send-texts), unless you allowed the recipient. An agent that can run commands on your Mac could approve its own texts, so don't give one that access.
- If you [approve from your phone](configuration.md#approve-from-your-phone), anyone who can use Messages as you can approve too, though they could already text as you. hilo can't read or change what the link shows. The page behind the link could, if someone took it over, so approve only what you expect, or host your own copy.
- If someone joins a group after you were shown its members, lata doesn't send that text. It can miss someone who joined moments before, or whom Messages on the Mac doesn't know about yet.
- lata checks the Messages database after each send, but a landline or invalid number can still look sent.
- SMS and RCS texts may not be encrypted.
- macOS lets the app that launches lata control Messages. Everything that app runs can then send texts too, without these limits.
- Texts waiting to be sent are kept in a file that only your account can read, and deleted once they have a result.

## Unknown senders and sign-in codes

Messages from people who aren't in your contacts are withheld by default, which covers most sign-in codes. Agents see that they wrote, but not what.

If you allow or save the sender, their codes reach the agent: a saved filter hides them only from `list_messages_since`. To hide a chat entirely, use [`LATA_DENY_CHATS`](configuration.md#choose-chats).

## Remote access

lata enforces these limits itself, so breaking into hilo's front end doesn't lift them. Remote agents get less than local ones:

- Only `list_messages_since` and `get_conversation`, so they can't send. Filters and allowed senders can be changed only on the Mac.
- Only the chats in `LATA_ALLOW_CHATS`, which must be set.
- Unknown senders are withheld even with `LATA_UNKNOWN_SENDERS=show`.
- [Limits on history and calls](configuration.md#environment-variables). Restarting resets the count of calls.

Each call is logged with its time, tool and message counts, without content, names or numbers. Invalid calls are logged too, and count toward the limit. Once the limit is reached, only the first refusal is logged.

If you [approve from your phone](configuration.md#approve-from-your-phone), the page can fetch what is waiting, encrypted. That doesn't count as a call. lata allows 20 of those a minute, and logs at most one line a minute about them.

## Other programs on your Mac

lata doesn't listen on a socket, so other programs can't connect to it. But folder access belongs to the app that launches lata, or to Node when hilo starts it, not to lata alone. Other programs running as you may be able to use that access to read your messages. See [hilo's Security doc](https://github.com/hilosylatas/hilo/blob/main/docs/security.md#other-programs-on-your-mac).
