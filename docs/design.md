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

- A first call without a cursor starts from now: it returns a cursor and no messages.
- Messages the user sent are included and flagged, so an agent can tell what has already been answered.
- ROWID is arrival order, not date order, because iCloud sync adds old messages late. `get_conversation` sorts by date instead.
- Messages with no chat link are treated as deleted by the user and omitted. If one is less than a minute old, the page stops before it in case the link hasn't been written yet.
- Known limits: a later edit is not reported again, because the ROWID doesn't change. A message scheduled with Send Later is returned when it is first written, marked `scheduled`, and later polls don't report when it actually sends.

### attributedBody decoding

On modern macOS most message text lives only in the `attributedBody` column (an NSArchiver typedstream blob) -- i.e., `text` is usually empty. We decode `attributedBody` first and fall back to `text`.

### Server-side filtering

Polling agents pay for every token. Filter on the Mac before returning:

- collapse tapbacks or reactions into the message they react to (or omit them)
- omit delivery and read-receipt noise
- optional allow and deny lists of chats, set by the user in lata's configuration
- saved filters, created by agents through MCP tools

Saved filters exist because wording can't be hardcoded: sign-in codes and other noise vary by company and language. An agent adds rules from what it sees, combining sender, chat, plain phrases and number length. There are no regular expressions, because a bad one could hang the server. Filters are stored on the Mac in a JSON file and apply to `list_messages_since` for every client. `get_conversation` ignores them, so a message hidden by mistake can still be found, and each poll reports how many messages each filter hid.

Saved filters reduce noise; they are not a security boundary. An agent can change them, and a malicious text could try to persuade it to. Unknown senders (below) and the chat allow and deny lists are the controls outside the agent's reach.

### Unknown senders

Anyone can text this Mac, so by default agents see only messages from people in Contacts and senders the user has allowed. For everyone else, both tools report the handle, chat, count and time in `withheld`, but never the text. This applies to each sender, so a stranger in a group is withheld while contacts in it are not. Any member can rename a group, even one who then leaves, so a group's custom name is shown only if its latest rename is on record from a known sender; otherwise lata lists the participants. Messages records the user's own renames with no sender (and without `is_from_me`), so those are trusted too.

`allow_sender` asks the user to confirm through the MCP client (elicitation), so the model can't approve it. A client that can't ask gets a refusal and a command for the user to run on the Mac. An agent that can run commands on the Mac could bypass this, so don't give one that access. If any Contacts account hasn't been read since lata started, the tools fail rather than treat everyone as unknown and move the cursor past them.

This narrows who can attempt prompt injection; it doesn't prevent it. Numbers can be spoofed, contacts' phones can be compromised, and people forward things. The agent's own permissions are the main defense.

### Contacts

Resolve handles (phone numbers or emails) to names from the local AddressBook database, read-only. Normalize phone numbers before matching.

### Scheduled export (experiment)

Until hilo exists, `src/export-cli.ts` can write new messages to a synced folder for a cloud agent to read ([setup](scheduled-export.md)). It uses the same read path as `list_messages_since`, but is stricter: it needs an explicit chat list, or an explicit `all`, and always withholds unknown senders. The sync service can read what it writes, which goes against the goal below that a relay can't. It exists to find out whether scheduled polling is useful, and may be removed after that.

## Send path (later)

Sending through AppleScript is fire-and-forget -- the script returns success whether or not the message was delivered -- so every send must be verified against chat.db after a delay (look for the outgoing row and its error or delivery state) before we report it as sent. For phone-number recipients, a failed iMessage can fall back to SMS/RCS. Idempotency keys prevent double sends on retry.

Not in scope yet.

## Operational constraints

- **Full Disk Access applies to the app that launches lata.** When a terminal or MCP client starts it, that is the app that needs access. For the daemon it is Node itself, granted to a specific binary path. If the daemon runs under a Node whose path changes on upgrade, FDA silently stops applying and chat.db becomes unreadable. Run the daemon from a stable path (Homebrew's `node@26` at `/opt/homebrew/opt/node@26/bin/node`) and upgrade deliberately. Future enhancement: a small signed app bundle.
- **The Mac must stay logged in, awake, and signed in to Messages.** FDA and Messages automation only work inside a user session, so this is a LaunchAgent, not a system daemon. For a laptop: on power, sleep disabled on power adapter, battery charge limit on.
- **chat.db is written constantly by Messages.** Use short read transactions; tolerate `SQLITE_BUSY` with a brief retry.

## Security

- Every incoming text is attacker-controlled input to an agent. Withholding unknown senders limits who can reach it, and read-only first limits the damage; sends will need explicit gates (allowlists, confirmation, rate limits).
- The relay should not be able to read message content. Terminate TLS on the Mac where possible.
- No message content in logs by default.

## Prior art

Read for inspiration; don't copy code without checking the license (and then attribute correctly).

- [daveremy/imessage-mcp](https://github.com/daveremy/imessage-mcp): typedstream parser for `attributedBody`.
- [tszaks/imessage-mcp](https://github.com/tszaks/imessage-mcp): post-send verification, SMS/RCS fallback, delivery-failure listing.
- [captainmark23/mac-apps-mcp PR #84](https://github.com/captainmark23/mac-apps-mcp/pull/84): attributedBody decoding in both TS and SQL, fixture-based tests, reporting what chat.db shows after a send.
- [carterlasalle/mac_messages_mcp](https://github.com/carterlasalle/mac_messages_mcp): the most established Python implementation.
- [shadow173/imessage-mcp](https://github.com/shadow173/imessage-mcp): relay-plus-OAuth architecture, idempotency keys, send allowlists.
