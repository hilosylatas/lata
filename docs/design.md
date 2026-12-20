# Design

## Goal

Allow AI agents -- especially cloud agents that poll -- discover work that arrives by text message. The target is iMessage, SMS, and RCS formats, including mixed groups with Android users.

## Architecture

```mermaid
flowchart TD
    agent["Cloud agent<br/>(MCP client)"]
    hilo["<b>hilo</b><br/>relay + auth<br/>(separate repo)"]

    subgraph mac["Always-on Mac"]
        lata["<b>lata</b><br/>daemon (this repo)"]
        db[("chat.db")]
        contacts[("Contacts")]
    end

    agent -- "HTTPS + OAuth" --> hilo
    lata -- "outbound connection<br/>opened by the Mac" --> hilo
    lata -. "read-only" .-> db
    lata -. "read-only" .-> contacts
```

Requests flow from the agent through hilo to lata, but the connection between lata and hilo is opened by the Mac, so nothing on the Mac listens on the public internet.

- **lata** (the can): reads Messages data and exposes MCP tools. Runs as a launchd LaunchAgent in the logged-in user's session.
- **hilo** (the string): makes lata reachable from the cloud with HTTPS and OAuth. Its own repo, also open source.
- The protocol between lata and hilo is a public, versioned interface. Anyone should be able to self-host the whole stack.

## Read path

### Cursor-based discovery

The primary tool is `list_messages_since(cursor)`. It returns new messages plus a next cursor based on `message.ROWID`.

A user glancing at messages on their phone marks messages as read, so we would lose the opportunity to review and create tasks from them. The client keeps the cursor, so nothing is skipped or double-counted across polls.

### attributedBody decoding

On modern macOS most message text lives only in the `attributedBody` column (an NSArchiver typedstream blob) -- i.e., `text` is usually empty. We decode `attributedBody` first and fall back to `text`.

### Server-side filtering

Polling agents pay for every token. Filter on the Mac before returning:

- drop 2FA and verification codes from short codes
- collapse tapbacks or reactions into the message they react to (or omit them)
- omit delivery and read-receipt noise
- optional allow and deny lists of chats

### Contacts

Resolve handles (phone numbers or emails) to names from the local AddressBook database, read-only. Normalize phone numbers before matching.

## Send path (later)

Sending through AppleScript is fire-and-forget -- the script returns success whether or not the message was delivered -- so every send must be verified against chat.db after a delay (look for the outgoing row and its error or delivery state) before we report it as sent. For phone-number recipients, a failed iMessage can fall back to SMS/RCS. Idempotency keys prevent double sends on retry.

Not in scope yet.

## Operational constraints

- **Full Disk Access is granted to a specific binary path.** If the daemon runs under a Node whose path changes on upgrade, FDA silently stops applying and chat.db becomes unreadable. Run the daemon from a stable path (Homebrew's `node@26` at `/opt/homebrew/opt/node@26/bin/node`) and upgrade deliberately. Future enhancement: a small signed app bundle.
- **The Mac must stay logged in, awake, and signed in to Messages.** FDA and Messages automation only work inside a user session, so this is a LaunchAgent, not a system daemon. For a laptop: on power, sleep disabled on power adapter, battery charge limit on.
- **chat.db is written constantly by Messages.** Use short read transactions; tolerate `SQLITE_BUSY` with a brief retry.

## Security

- Every incoming text is attacker-controlled input to an agent. Read-only first limits the damage; sends will need explicit gates (allowlists, confirmation, rate limits).
- The relay should not be able to read message content. Terminate TLS on the Mac where possible.
- No message content in logs by default.

## Prior art

Read for inspiration; don't copy code without checking the license (and then attribute correctly).

- [daveremy/imessage-mcp](https://github.com/daveremy/imessage-mcp): typedstream parser for `attributedBody`.
- [tszaks/imessage-mcp](https://github.com/tszaks/imessage-mcp): post-send verification, SMS/RCS fallback, delivery-failure listing.
- [captainmark23/mac-apps-mcp PR #84](https://github.com/captainmark23/mac-apps-mcp/pull/84): attributedBody decoding in both TS and SQL, fixture-based tests, reporting what chat.db shows after a send.
- [carterlasalle/mac_messages_mcp](https://github.com/carterlasalle/mac_messages_mcp): the most established Python implementation.
- [shadow173/imessage-mcp](https://github.com/shadow173/imessage-mcp): relay-plus-OAuth architecture, idempotency keys, send allowlists.
