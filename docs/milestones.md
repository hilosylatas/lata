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

## 2. Crawl: cloud agent reaches lata through a local session

Before hilo exists, a cloud agent can start a session on the Mac (for example Claude Code's remote control) that calls lata's tools and reports back.

- [ ] Document the setup, including what the agent may do: texts are untrusted, so anything beyond drafting needs the user's approval
- [ ] Run it as a scheduled poll and see whether the cost per poll is acceptable

## 3. Walk: hilo relay and auth

Separate repo. Provides authennticated remote access to lata.

- [ ] Define and version the lata <> hilo protocol
- [ ] Single-user OAuth (pre-registered public client, S256 PKCE, 401 with protected-resource metadata)
- [ ] Prove the handshake with a trivial echo tool before wiring in lata
- [ ] LaunchAgent install for lata

## 4. Sending, verified

- [ ] Send with post-send verification against chat.db
- [ ] SMS/RCS fallback for phone-number recipients
- [ ] Idempotency keys, allowlists, rate limits
