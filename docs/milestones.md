# Milestones

Each milestone should be usable on its own before the next starts.

## 1. Read-only local MCP server

A stdio MCP server, run manually on the Mac host.

- [x] Project scaffold: TypeScript, `node:sqlite`, MCP SDK, test runner, lint and typecheck
- [x] Open `chat.db` read-only; clear error when Full Disk Access is missing
- [x] `attributedBody` decoder with fixture tests (include one-byte and 0x81 length-prefix cases)
- [x] Apple timestamp conversion
- [x] Contact name resolution from AddressBook
- [x] Tool `list_messages_since(cursor?, limit?)`: new messages across all chats, oldest first, with next cursor
- [x] Filters: tapbacks, receipts, group events; optional chat allow and deny lists; saved filters that agents manage (`add_filter`, `list_filters`, `remove_filter`), for example for 2FA codes
- [x] Withhold unknown senders: show only contacts and senders the user has allowed
- [x] Tool `get_conversation(chat, limit?, before?)`: recent history for one chat, for context
- [x] Verified against the real chat.db on the Mac (iMessage from a contact, and a group rename; SMS/RCS, unknown senders and mixed groups still to try live)

**Done when:** an MCP client on the Mac can poll `list_messages_since` repeatedly and see each new text exactly once, with correct bodies and names.

## 2. Crawl: a cloud agent reads texts before hilo exists

Find out whether an agent does anything useful with incoming texts before building the relay.

### 2a. By hand, through a local session

A cloud agent messages a Claude Code session on the Mac (remote control), which calls lata's tools and reports back.

- [x] Poll once from a cloud agent, with the session limited to `list_messages_since` and `get_conversation` (no shell or file access)
- [x] [Document the setup](remote-session.md), including what the agent may do: texts are untrusted, so anything beyond drafting needs the user's approval
- [x] Observe during 2b, as they come up: an unknown sender is withheld, SMS/RCS and mixed groups arrive correctly, and a repeat poll returns nothing already seen

This stays manual: the agent we tried (Claude Duet) reports that it can message another session only within ten minutes of something the user typed, so its scheduled runs can't reach a local session.

### 2b. Scheduled, through a file

A small script on the Mac polls lata on a schedule, with no AI session involved, and writes new messages to a synced folder. The cloud agent's own scheduled run reads them from there. [Setup](scheduled-export.md).

- [x] Script that reuses lata's read path, keeps its own cursor, and moves it forward only after the file is safely written
- [x] Only chats the user lists are included, or every chat if the user sets `all`; with neither, it exports no messages and reports the error
- [x] Unknown senders stay withheld, and saved filters apply
- [x] Files are deleted after about a day, and the script's logs contain no message content
- [x] Runs hourly from a LaunchAgent, using the stable Node path; document that Full Disk Access then covers anything that Node runs
- [x] The agent only suggests tasks: it never replies or acts on what a text says
- [x] Try it: ran for a day in December 2026, then turned off because hilo could replace it
- [ ] Decide whether to keep or delete the export, once a cloud agent polls through hilo unattended

Tradeoff: message text sits in the synced folder, readable by that service, which hilo is meant to avoid. This is an experiment, not the long-term design.

**Done when:** we know whether scheduled polling is useful enough to justify hilo.

## 3. Walk: hilo relay and auth

[Separate repo](https://github.com/hilosylatas/hilo). Provides authenticated remote access to lata. See [design](design.md#architecture) for the parts.

### 3a. The pipe

- [x] Define and version the relay protocol
- [x] Relay that forwards encrypted connections by hostname, without decrypting them
- [x] Mac side that dials out, and gets a certificate whose key never leaves the Mac

**Done when:** a browser opens a test page served from the Mac, through the deployed relay.

### 3b. The front end

- [x] Sandboxed process on the Mac, which can't read messages even if Node has Full Disk Access
- [x] Single-user OAuth (pre-registered clients, with a secret for Claude's hosted apps; S256 PKCE; 401 with protected-resource metadata), approved with a passkey
- [x] Prove the handshake with a trivial echo tool before wiring in lata

**Done when:** Claude calls the echo tool on the Mac.

### 3c. Connect lata

- [x] Stop other local programs from reaching lata: hilo starts it and holds the only connection, so there is no socket ([#9](https://github.com/hilosylatas/lata/issues/9), [design](design.md#security))
- [x] Limits on remote requests, enforced by lata ([#8](https://github.com/hilosylatas/lata/issues/8))
- [x] A LaunchAgent that starts both, checked against the real Messages database
- [x] A cloud agent's scheduled run picks up a new text through hilo, with nobody involved
- [x] Show reactions that may answer a message ([#10](https://github.com/hilosylatas/lata/issues/10))

**Done when:** a cloud agent polls new texts unattended.

## 4. Run: sending, verified

Agents can reply to conversations, start new ones, and send a batch of individual texts. Every send is checked against chat.db. Sending is off until the user turns it on.

- **Replies** need no approval if a contact or allowed sender in the chat has texted recently, and nobody has answered since.
- **Starting a conversation** needs approval, unless everyone in it is on a list of allowed recipients.
- **A batch** needs one approval, which covers its exact recipients and texts.

New group chats, attachments and sending reactions are not included.

### 4a. Live test

- [x] Find out which permissions macOS 27.3 asks for, and whether sending works unattended from a LaunchAgent ([#3](https://github.com/hilosylatas/lata/issues/3))
- [x] Pass text to `osascript` without showing it in the process list
- [x] Send to an existing group
- [x] Record what chat.db shows for iMessage, SMS and RCS, for successes and failures

**Done when:** the design says how to send, and how to tell what happened.

### 4b. Local sending

- [x] Send, then verify against the new row in chat.db
- [x] Stop reading tools from marking a delivered message as `failed`
- [x] SMS/RCS fallback for phone numbers, only after a definite iMessage error
- [x] Outbox with pacing, idempotency keys and a pause after repeated failures; an interrupted send is never repeated
- [x] Rules for replies, allowed recipients and approval, with an hourly limit on unapproved texts
- [x] Tools to send one text or a batch, check results and cancel

**Done when:** an MCP client on the Mac sends an approved batch, with a verified result for each text.

### 4c. Approval from a phone

The user gets a text with a link and a code, and replies to approve. hilo isn't trusted to show what is waiting ([design](design.md#approval-from-a-phone)). 4c-2 replaced this.

- [x] Live test: a text to yourself alerts the phone, and lata can recognize the reply
- [x] Text the user when something is waiting for approval, and read the reply
- [x] hilo passes on what is waiting, encrypted
- [x] Page outside hilo that checks it, and shows every recipient and text

**Done when:** the user approves a batch from a phone, away from the Mac.

### 4c-2. Approval in a Home Screen app

Replaces the texts in 4c with notifications and a passkey ([#20](https://github.com/hilosylatas/lata/issues/20), [design](design.md#in-the-app)).

- [x] First test on an iPhone: notifications arrive, and passkeys work in a Home Screen app. The longer test of how dependable they are was skipped, to try them in real use instead
- [x] Connect a phone with a QR code, and replace or remove it
- [x] Notify the connected phone, and check the signature that comes back
- [x] hilo passes on the answer
- [x] The page can be installed, and approves or cancels
- [x] After approving, the app shows how sending goes
- [x] Live test with all three: approving, following two texts until they were sent, and cancelling. Notifications also arrived with the app closed. A Focus silenced one, but the batch was still there later. A paired watch showed one while the phone was locked, but it can only be opened on the phone
- [x] Remove approval by text

**Done when:** the user approves a batch in the app, away from the Mac.

### 4d. Cloud agents

- [x] Offer the send tools to remote agents, with the same rules
- [x] A `reply` tool, for one answer without approval; other texts need it even if the person wrote recently
- [x] Only one lata sends at a time, and checks again just before sending
- [x] Log each result without names, numbers or text
- [x] Live test: a scheduled cloud agent answered a text unattended, and a text it asked to send went out once approved on the phone. Batches take the same path, and were approved from a phone in 4c

**Done when:** a cloud agent answers a text unattended, and a batch approved from a phone goes out with verified results.

### 4e. Allow a sender from a phone

An agent can ask to allow a sender, and the user can confirm it in the [app](design.md#allow-a-sender-from-a-phone), not only on the Mac.

- [x] When the user doesn't confirm on the Mac, notify the connected phone, and show who the sender is and what allowing them means
- [x] Remote agents can ask too, but only about someone who wrote recently
- [x] Change the list only with the passkey's signature
- [x] Show only a valid number, short code or email, so that an agent can't add its own wording
- [x] Share the limits on sends waiting for approval: one request at a time, and 5 notifications an hour. A send takes the place of a sender
- [x] Live test: a cloud agent asked about two senders. Allowing one on the phone showed the texts that were withheld, and after declining the other, asking again didn't notify the phone

Removing a sender needs no approval, because it only narrows what agents can read.

**Done when:** the user allows a sender from a phone, away from the Mac, and nothing an agent does can allow one without the user.

### 4f. Allow a recipient while approving

When approving a single text in the [app](design.md#allow-a-recipient-while-approving), the user can stop being asked about that recipient. Without this, they can do that only on the Mac.

- [x] A checkbox on the approval screen, off by default: "Don't ask me again when sending messages to [name]". It shows the number or email too, because that is what gets allowed
- [x] Only for one text to one recipient, not for a batch
- [x] Groups, and people who aren't in Contacts, only if the user turns that on in lata's settings
- [x] lata adds the recipient that it has for that text, and only if the passkey signed that choice
- [x] Agents can't ask for this, or check the box
- [x] The hourly limit still applies, and the user can remove the recipient on the Mac
- [x] Live test with a person and a group

**Done when:** the user checks the box while approving a text on the phone, and the next text to that person goes out without approval.

### 4g. Alert on unexpected certificates

hilo [checks public logs](https://github.com/hilosylatas/hilo/issues/2) for certificates that the Mac didn't request. The user gets a warning, and can [pause remote access](design.md#pausing-remote-access) at once.

- [x] Remote access is off unless a valid file says that it is on
- [x] Pause from a dialog on the Mac, or with a command
- [x] Only hilo's command resumes, after it has checked the certificates
- [ ] Notify the connected phone too, with a button that pauses
- [ ] Live test: a certificate that hilo doesn't recognize, pausing from the phone, and resuming on the Mac

**Done when:** the user is away from the Mac, hears of an unexpected certificate, and pauses remote access from the phone.
