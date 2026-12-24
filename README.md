<picture>
  <source media="(prefers-color-scheme: dark)"
          srcset="https://github.com/user-attachments/assets/ab285f4d-267e-44eb-b246-27c750a1e705">
  <img alt="Hilos y Latas: two tin cans joined by a string"
       src="https://github.com/user-attachments/assets/d7683f51-06af-4742-add7-e76fef70e9aa"
       width="480">
</picture>

# lata

**lata** is the Mac-side half of **Hilos y Latas** ("strings and cans"): a macOS daemon that gives AI agents access to your text messages over [MCP](https://modelcontextprotocol.io). What could go wrong?

It reads the Messages database on an always-on Mac and exposes iMessage, SMS, and RCS conversations -- including mixed groups with Android users -- as MCP tools. It's built for agents that poll on a schedule and need to discover work that arrives by text, the way they already can with email.

> **Status: early development.** The local, read-only MCP server works; remote access and sending do not exist yet. See [milestones](docs/milestones.md). Until then, a cloud agent can read texts [by hand through a Claude Code session](docs/remote-session.md) or [on a schedule through a synced folder](docs/scheduled-export.md).

## How it fits together

```mermaid
flowchart LR
    agent["Cloud agent<br/>(MCP client)"] -- "HTTPS + OAuth" --> hilo["<b>hilo</b><br/>relay + auth"]
    lata["<b>lata</b><br/>this repo"] -- "outbound connection" --> hilo
    lata -. "read-only" .-> db[("Messages<br/>+ Contacts")]
```

- **lata** (the can) runs on your Mac next to Messages.
- **hilo** (the string) is a separate repo that makes lata reachable from the cloud, with authentication.

Both are open source, and you can self-host the whole stack. Details are in [docs/design.md](docs/design.md).

## What it does

- `list_messages_since(cursor)`: new messages since the last poll, each seen exactly once, with sender names resolved from Contacts
- `get_conversation(chat)`: recent history for one conversation, for context
- Filters out tapbacks and group events before anything reaches the agent
- `add_filter`, `list_filters`, `remove_filter`: saved rules an agent can create to hide other noise, such as sign-in codes, from `list_messages_since`
- Withholds messages from people who aren't in your contacts, reporting only that they wrote. `allow_sender`, `list_allowed_senders` and `remove_allowed_sender` manage exceptions, and you confirm each new one

Sending comes later, and only with delivery verification. Messages' scripting interface reports success whether or not a message was delivered, so lata will check the Messages database before reporting a send as sent.

## Requirements

- A Mac that stays on, logged in, and signed in to Messages
- Node 26 (Homebrew `node@26`)
- Full Disk Access for the app that launches lata (your terminal or MCP client), to read Messages and Contacts

## Setup

1. Run `npm ci`. There is no build step.
2. In System Settings > Privacy & Security > Full Disk Access, enable the app that will launch lata, then restart it. This lets everything that app runs read your protected files, not only lata.
3. Add lata to your MCP client as a stdio server. For Claude Code:

   ```sh
   claude mcp add lata -- /opt/homebrew/opt/node@26/bin/node "$PWD/src/server.ts"
   ```

Optional environment variables:

| Variable | Purpose |
| --- | --- |
| `LATA_ALLOW_CHATS` | Comma-separated chats to include, or `all`. If unset, all are included, except by the scheduled export, which then exports nothing. |
| `LATA_DENY_CHATS` | Comma-separated chats to hide. Wins over the allow list. |
| `LATA_DEFAULT_COUNTRY_CODE` | Calling code for numbers saved without one. Default `1`. |
| `LATA_UNKNOWN_SENDERS` | `withhold` (default) or `show`. |
| `LATA_ALLOWED_SENDERS_FILE` | Where allowed senders are kept. Default `~/Library/Application Support/lata/allowed-senders.json`. |
| `LATA_FILTERS_FILE` | Where saved filters are kept. Default `~/Library/Application Support/lata/filters.json`. |
| `LATA_CHAT_DB`, `LATA_ADDRESS_BOOK_DIR` | Use other database locations. |

Only the [scheduled export](docs/scheduled-export.md) uses these:

| Variable | Purpose |
| --- | --- |
| `LATA_EXPORT_DIR` | Full path of the folder to write to. Required, and must exist. |
| `LATA_EXPORT_RETENTION_HOURS` | How long exported files are kept. Default `24`. |
| `LATA_EXPORT_STATE_FILE` | Where the export keeps its cursor. Default `~/Library/Application Support/lata/export-state.json`. |

Entries in the chat lists can be a phone number or email, which match only the direct chat with that person, or a `chat_id` from lata's output, which also works for groups. These lists choose chats; within them, unknown senders are still withheld.

To allow a sender who isn't in your contacts, ask your agent, or run this on the Mac:

```sh
npm run senders -- allow "+1 555 010 0001"   # also: list, remove
```

## Privacy and security

- lata opens the Messages database **read-only** and never writes to it.
- Message content is never logged by default.
- Messages from unknown senders are withheld by default, which covers most sign-in codes. If you allow or save the sender, their codes reach the agent: a saved filter hides them only from `list_messages_since`. To hide a chat entirely, use `LATA_DENY_CHATS`.
- Every incoming text is untrusted input to an AI agent. Think about who can text you before you connect an agent that can act on what it reads.

## Contributing

The project is young and the design is still moving. Open an issue before starting anything large. If you're using a coding agent, it should read [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE)

---

Not affiliated with or endorsed by Apple. iMessage is a trademark of Apple Inc.
