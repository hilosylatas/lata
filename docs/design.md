# Design

## Goal

Allow AI agents -- especially cloud agents that poll -- discover work that arrives by text message. The target is iMessage, SMS, and RCS formats, including mixed groups with Android users.

## Architecture

```mermaid
flowchart TD
    agent["Cloud agent<br/>(MCP client)"]
    relay["<b>hilo relay</b><br/>public server, can't decrypt"]

    subgraph mac["Always-on Mac"]
        front["<b>hilo front end</b><br/>TLS + sign-in, sandboxed"]
        lata["<b>lata</b><br/>daemon (this repo)"]
        db[("chat.db")]
        contacts[("Contacts")]
    end

    agent -- "HTTPS + OAuth" --> relay
    relay -- "same encrypted traffic, over<br/>connections the Mac opened" --> front
    front -- "private pipe" --> lata
    lata -. "read-only" .-> db
    lata -. "read-only" .-> contacts
```

Requests flow from the agent through hilo to lata, but the Mac opens every connection to the relay, so nothing on the Mac listens on the public internet.

- **lata** (the can): reads Messages data and exposes MCP tools. For remote access, hilo's launcher starts it from a LaunchAgent in the logged-in user's session.
- **hilo** (the string): makes lata reachable from the cloud. [Its own repo](https://github.com/hilosylatas/hilo), also open source, with three parts:
  - The **relay** is a public server. It forwards encrypted connections by hostname and has no key to decrypt them.
  - The **front end** runs on the Mac, in a sandbox that can't read Messages. It ends TLS, signs the user in, and passes only authorized requests to lata.
  - The **launcher** runs on the Mac. It starts lata and the front end, and joins them with a pipe. It has no network code.
- The protocol between the relay and the Mac is a public, versioned interface. Anyone should be able to self-host the whole stack.

## Read path

### Cursor-based discovery

The primary tool is `list_messages_since(cursor)`. It returns new messages plus a next cursor based on `message.ROWID`.

A user glancing at messages on their phone marks messages as read, so we would lose the opportunity to review and create tasks from them. The client keeps the cursor, so nothing is skipped or double-counted across polls.

- A first call without a cursor starts from now: it returns a cursor and no messages.
- Messages the user sent are included and flagged, so an agent can tell what has already been answered.
- ROWID is arrival order, not date order, because iCloud sync adds old messages late. `get_conversation` sorts by date instead.
- Messages with no chat link are treated as deleted by the user and omitted. If one is less than a minute old, the page stops before it in case the link hasn't been written yet.
- Known limits: a later edit is not reported again, because the ROWID doesn't change. A message scheduled with Send Later is returned when it is first written, marked `scheduled`, and later polls don't report when it actually sends.

### attributedBody decoding

On modern macOS most message text lives only in the `attributedBody` column (an NSArchiver typedstream blob) -- i.e., `text` is usually empty. We decode `attributedBody` first and fall back to `text`.

### Server-side filtering

Polling agents pay for every token. Filter on the Mac before returning:

- omit reactions between other people, and return the ones that may be an answer (see below)
- omit delivery and read-receipt noise
- optional allow and deny lists of chats, set by the user in lata's configuration
- saved filters, created by agents through MCP tools

### Reactions

A thumbs up can answer a question, so both tools return reactions by the user and reactions to the user's messages. Other people's reactions to each other are only counted, because a busy group would flood the agent. This misses some useful cases, such as several people agreeing to someone else's plan.

- Each reaction is its own entry, with the emoji and the ID and start of the original message, which may have come in an earlier poll. Messages stores reactions from SMS and RCS the same way. A few arrive as ordinary texts (`Liked "..."`), and are returned as such.
- Taking a reaction back deletes its row and adds a new one (checked on macOS 27.3), so a later poll reports it as `removed`. If both happen between two polls, only the removal is seen. Changing a reaction also replaces its row, so the latest one counts.
- The original's text is left out if its sender is unknown or it is past the history limit for remote requests. Messages also puts a quote of the original in the reaction's own text, so lata never returns that.
- A reaction is omitted if its original is missing or in a different chat, which could be one the user has hidden.
- Unknown senders' reactions to the user are counted in `withheld`, like their messages.
- Saved filters on a sender or chat hide reactions too. Filters with a text or number condition never do, because a reaction has no text of its own. If a filter hides the original, the reaction is still returned but without the original's text, so a thumbs up on a sign-in code doesn't send the code. This uses the filters in place at the time of the poll. `get_conversation` ignores filters here too.

### Saved filters

Saved filters exist because wording can't be hardcoded: sign-in codes and other noise vary by company and language. An agent adds rules from what it sees, combining sender, chat, plain phrases and number length. There are no regular expressions, because a bad one could hang the server. Filters are stored on the Mac in a JSON file and apply to `list_messages_since` for every client. `get_conversation` ignores them, so a message hidden by mistake can still be found, and each poll reports how many messages each filter hid.

Saved filters reduce noise; they are not a security boundary. An agent can change them, and a malicious text could try to persuade it to. Unknown senders (below) and the chat allow and deny lists are the controls outside the agent's reach.

### Unknown senders

Anyone can text this Mac, so by default agents see only messages from people in Contacts and senders the user has allowed. For everyone else, both tools report the handle, chat, count and time in `withheld`, but never the text. This applies to each sender, so a stranger in a group is withheld while contacts in it are not. Any member can rename a group, even one who then leaves, so a group's custom name is shown only if its latest rename is on record from a known sender; otherwise lata lists the participants. Messages records the user's own renames with no sender (and without `is_from_me`), so those are trusted too.

`allow_sender` asks the user to confirm through the MCP client (elicitation), so the model can't approve it. A client that can't ask gets a refusal and a command for the user to run on the Mac. An agent that can run commands on the Mac could bypass this, so don't give one that access. If any Contacts account hasn't been read since lata started, the tools fail rather than treat everyone as unknown and move the cursor past them.

This narrows who can attempt prompt injection; it doesn't prevent it. Numbers can be spoofed, contacts' phones can be compromised, and people forward things. The agent's own permissions are the main defense.

### Contacts

Resolve handles (phone numbers or emails) to names from the local AddressBook database, read-only. Normalize phone numbers before matching.

### Scheduled export (experiment)

Without hilo, `src/export-cli.ts` can write new messages to a synced folder for a cloud agent to read ([setup](scheduled-export.md)). It uses the same read path as `list_messages_since`, but is stricter: it needs an explicit chat list, or an explicit `all`, and always withholds unknown senders. The sync service can read what it writes, which goes against the goal below that a relay can't. It exists to find out whether scheduled polling is useful, and may be removed after that.

## Send path

Agents on the Mac can send when the user turns it on. Sending by remote agents comes later ([milestone 4](milestones.md#4-run-sending-verified)). What this says about Messages comes from live tests on macOS 27.3, plus counts of past sends.

### Sending

- lata asks Messages to send, through `osascript`. The text goes in through stdin, because other programs can see a command's arguments.
- **Permission:** macOS asks once whether the app that launched lata may control Messages (Automation). When a LaunchAgent starts it, that app is Node, so other programs that run that Node could send too. After that, sending works with the screen locked.
- **One person** is addressed by number or email, on a chosen service. Addressing a direct chat by its ID also works, but Messages then picks the service, apparently the last one used.
- **A group** can only be addressed by its chat ID. Several groups can share a name and even the same members, so approval must show more than the name.
- Asking for SMS lets Messages use RCS if it can. There is no need to choose between them.

### Verifying

`osascript` reports success whether or not a message is delivered, so lata checks chat.db: it notes the last row before sending, then looks for a new outgoing row with the same text in the right chat. The row usually appears within a second. A long text with emoji and a link is still one row.

| Row shows | Meaning |
| --- | --- |
| `is_delivered` | Delivered, even if an error appears later |
| `is_sent`, no error | Sent. A group text or SMS may never be marked delivered |
| An error, and neither sent nor delivered | Failed. A failed iMessage usually has error 22 |
| Anything else | Unclear |

- **Only a definite failure is retried,** once, as SMS/RCS, and only for a phone number. Retrying an unclear result could text someone twice.
- **Messages can wrongly report a failure.** Two texts forced to SMS for an iPhone user arrived as RCS and were marked delivered. Exactly three minutes later, Messages marked them "Not Delivered" (error 4). Trying iMessage first avoids this case.
- **Not detectable:** a landline or invalid number can look sent.
- A chat's own service label can be out of date: a group labelled RCS sent by iMessage. Use the message's.

### Approval

A text could try to talk an agent into sending something, so the agent doesn't decide who it can text.

- **Replies** go out without approval if a contact or allowed sender wrote in that chat in the last 7 days. Having texted someone before isn't enough, or a monthly batch would need approval only once. Reactions don't count, and a stranger's text never does, even with `LATA_UNKNOWN_SENDERS=show`.
- **Anyone else** needs approval, unless every person in the conversation is an allowed recipient. That list is separate from allowed senders, and only the user can change it, on the Mac.
- **A batch** goes out without approval only if every text in it could. Otherwise the user approves all of it once.
- **An hourly limit** applies to texts sent without approval. Extra ones wait for approval instead of being refused.
- **Only one request can wait for approval at a time.** Another gets an error that names it. The user can deal with the first one, or have the agent submit the new one again with `replaces`, which cancels the first. Naming it means that an agent can't discard something it doesn't know about. Whatever needs no approval still goes out.
- The user sees each recipient's name and number, a group's members, and the exact text. Invisible characters are refused, except where emoji or a script needs them, and each line of a text is marked, so that a text can't hide something or pass for another recipient.
- **A group's members are saved with the request,** and compared with the current ones just before sending. If someone has joined, that text isn't sent, and the rest of the batch goes on. Someone leaving changes nothing. lata knows only the members that Messages on the Mac has recorded, so someone who joined moments ago can be missed.

### Approval from a phone

The user can also approve by replying to a text from lata. hilo carries what is waiting to the phone, but lata doesn't trust hilo's front end. If hilo served the approval page itself, someone who broke into it could show one batch and have another approved, whatever the user signed with, because a passkey prompt can't show what is being signed.

1. lata encrypts the recipients and texts with a new key, and texts the user a count, a 6-digit code and a link. The link points to a static page that hilo doesn't serve. The part after the `#`, which browsers don't send to the page's host, holds the format version, hilo's hostname, the batch's ID and the key.
2. The page gets the encrypted batch from hilo by its ID, checks it, decrypts it and shows it.
3. The user replies with the code to approve that batch, or `c` to cancel it. lata reads the reply from chat.db.

- **The ID is the hash of the encrypted batch,** so the front end can't swap it, even if it learns the key. The key keeps the front end from reading what is waiting.
- **Recipients are sent in parts,** so that the page can show each name and number apart. In one line, names in Hebrew or Arabic can put a number next to the wrong person.
- **The code says which batch the user read.** Another could take its place just before the reply, so `c` counts only if the user wrote it after the text about the current one was sent. The code isn't a secret that protects anything: what matters is who the reply is from.
- **A reply counts only if** the user sent it by iMessage, in a chat with themselves, after the text that asked. That can be the chat for any of their addresses, not only the one lata texted. chat.db usually has two copies, one marked as sent by the user and one received, but sometimes only the second. So a received copy counts too, if it came from an address of the user's that has had messages in the last 30 days, because an older one may belong to someone else by now. That relies on Apple to check who sends an iMessage. The two copies count once, even if lata asks about something else in between. A received copy of what lata sent for an agent never counts. An SMS never counts, because its sender is easy to fake. Anyone who can send such a reply could already text as the user.
- **Agents can't text any of the user's own addresses** while this is on. chat.db lists them in `destination_caller_id`. Even while it's off, agents can't send them just `c` or six digits, because another client that shares the outbox may be waiting for an answer.
- **Agents never see the link, or the user's replies.** The reading tools leave out any message that has a link, in whatever chat, and any that is only `c` or six digits in the user's chats with themselves. A reply could hold a code that is still waiting, if lata hasn't seen it yet.
- The text goes through the outbox, by iMessage only. If it certainly didn't go out, lata tells the agent why, and texts the user again only if the agent repeats the call. If that's unclear, it is never repeated. lata answers each reply once, so that a mistyped code doesn't look like silence. At most 5 requests an hour reach the user, so that an agent can't flood the user. The rest can be approved on the Mac.
- **Remaining risk:** whoever controls the page's host could show a false list or leak a batch that is opened. They would also need to get a bad batch into the outbox.

Live test on macOS 27.3, with a text sent from the Mac to the user's own number:

- The iPhone alerts on its lock screen, or on a paired Apple Watch instead when one is being worn.
- A link of about 150 characters arrives whole.
- Every message in that chat is stored twice: once with `is_from_me`, and again about 2 seconds later without it. A reply from the phone arrives within a second.
- Sometimes a reply from the phone has only the second copy, stored in the chat for the address it was sent from. It isn't known why. The phone was showing the user's number and email as two contacts, each with its own conversation.
- Nobody has tried to fake a reply by iMessage.

### Outbox

Texts wait in a small SQLite file that only the user can read, because several lata processes can run at once. Each text is deleted once it has a result.

- Texts go out one at a time, 10 to 20 seconds apart. A single text goes ahead of a batch. The same text to the same person waits until the first has a result, or one message could count for both.
- A batch pauses after three texts in a row fail or are unclear, or at once if macOS doesn't let lata control Messages. Approving something the user had paused also resumes it.
- lata notes its place in chat.db before asking Messages to send. If it stops midway, the next lata looks for the message, and never sends it again. A text that never got that far goes back in the queue.
- Whatever hasn't been sent a day after it was added or approved expires.
- Each request has an ID that the client chooses. Repeating a call returns the first result. IDs are remembered for 30 days.

## Operational constraints

- **Folder access applies to the app that launches lata.** lata needs [two protected folders](setup.md#folder-access), not the whole disk. When a terminal or MCP client starts it, that is the app that needs access. For the daemon it is Node itself, granted to a specific binary path. If the daemon runs under a Node whose path changes on upgrade, the access silently stops applying and chat.db becomes unreadable. Run the daemon from a stable path (Homebrew's `node@26` at `/opt/homebrew/opt/node@26/bin/node`) and upgrade deliberately. Future enhancement: a small signed app bundle.
- **The Mac must stay logged in, awake, and signed in to Messages.** Folder access and Messages automation only work inside a user session, so this is a LaunchAgent, not a system daemon. For a laptop: on power, sleep disabled on power adapter, battery charge limit on.
- **chat.db is written constantly by Messages.** Use short read transactions; tolerate `SQLITE_BUSY` with a brief retry.

## Security

- Every incoming text is attacker-controlled input to an agent. Withholding unknown senders limits who can reach it, and read-only first limits the damage; sends will need explicit gates (allowlists, confirmation, rate limits).
- The relay has no key to read message content, because TLS ends on the Mac. The precise promise is "hilo doesn't have the keys to read your messages", not "hilo could never read them": whoever controls the hostname's DNS could obtain another certificate and intercept traffic. That is an active attack, visible in public certificate logs, and using your own domain keeps that control with you.
- The relay can't check access tokens, because they are encrypted too, so strangers' connections reach the front end. That is why it is a separate, sandboxed process.
- **lata has no socket.** Any program running as the same user could connect to one and borrow lata's folder access, and file permissions wouldn't help. The pipe between lata and the front end has no name or address that another program could open. Such a program could also open a debugger in lata by sending it a signal, unless Node runs with `--disable-sigusr1`. hilo's launcher sets that, and so do the commands in lata's docs. lata can't enforce it when something else starts it.
- **Other programs on the Mac are still a risk.** Folder access is granted to Node, so a program running as the user can have launchd run its own script with that Node. It could also change lata's code or Homebrew's files. Only a signed app that contains lata would fix this ([hilo #14](https://github.com/hilosylatas/hilo/issues/14)).
- The front end shares the launcher's Node, so its sandbox is what keeps it away from Messages. A second copy of Node wouldn't add much, because we expect macOS to apply the launching job's access to the programs it starts.
- lata doesn't fully trust the front end, because someone who breaks into it could make calls that look authorized. For remote requests, lata itself must enforce: read tools only, chat lists, unknown senders withheld, a limit on how far back they can read, a rate limit, and an access log without message content. `src/remote.ts` does this. The front end can also ask for an encrypted batch by its ID, for [approval from a phone](#approval-from-a-phone), which it can't read or change. Those lookups have their own limit, only read the outbox, and add at most one line a minute to the log. A flood of them could stop the page from loading for a while, but not reveal or approve anything. Cursors and chat IDs can be forged, so the history limit goes by each message's date, and a chat with nothing recent looks the same as one that doesn't exist.
- No message content in logs by default.

## Prior art

Read for inspiration; don't copy code without checking the license (and then attribute correctly).

- [daveremy/imessage-mcp](https://github.com/daveremy/imessage-mcp): typedstream parser for `attributedBody`.
- [tszaks/imessage-mcp](https://github.com/tszaks/imessage-mcp): post-send verification, SMS/RCS fallback, delivery-failure listing.
- [captainmark23/mac-apps-mcp PR #84](https://github.com/captainmark23/mac-apps-mcp/pull/84): attributedBody decoding in both TS and SQL, fixture-based tests, reporting what chat.db shows after a send.
- [carterlasalle/mac_messages_mcp](https://github.com/carterlasalle/mac_messages_mcp): the most established Python implementation.
- [shadow173/imessage-mcp](https://github.com/shadow173/imessage-mcp): relay-plus-OAuth architecture, idempotency keys, send allowlists.
