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

> **Status: early development.** Nothing is usable yet. See [milestones](docs/milestones.md).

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

## What it does (planned)

- `list_messages_since(cursor)`: new messages since the last poll, each seen exactly once, with sender names resolved from Contacts
- `get_conversation(chat)`: recent history for one conversation, for context
- Filters out noise like verification codes, tapbacks, and receipts before anything reaches the agent

Sending comes later, and only with delivery verification. Messages' scripting interface reports success whether or not a message was delivered, so lata will check the Messages database before reporting a send as sent.

## Requirements

- A Mac that stays on, logged in, and signed in to Messages
- Node 26 (Homebrew `node@26`)
- Full Disk Access for the Node binary that runs lata, to read the Messages database

## Privacy and security

- lata opens the Messages database **read-only** and never writes to it.
- Message content is never logged by default.
- Every incoming text is untrusted input to an AI agent. Think about who can text you before you connect an agent that can act on what it reads.

## Contributing

The project is young and the design is still moving. Open an issue before starting anything large. If you're using a coding agent, it should read [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE)

---

Not affiliated with or endorsed by Apple. iMessage is a trademark of Apple Inc.
