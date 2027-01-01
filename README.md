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

> **Status: early development.** The local MCP server works, and [hilo](https://github.com/hilosylatas/hilo) makes it available to cloud agents. Sending is new, and off by default. See [milestones](docs/milestones.md). Without hilo, a cloud agent can read texts [by hand through a Claude Code session](docs/remote-session.md) or [on a schedule through a synced folder](docs/scheduled-export.md).

## How it fits together

```mermaid
flowchart LR
    agent["Cloud agent<br/>(MCP client)"] -- "HTTPS + OAuth" --> hilo["<b>hilo</b><br/>relay + auth"]
    hilo -- "private pipe" --> lata["<b>lata</b><br/>this repo"]
    lata -. "read-only" .-> db[("Messages<br/>+ Contacts")]
    lata -. "send, if on" .-> app["Messages app"]
```

- **lata** (the can) runs on your Mac next to Messages.
- **hilo** (the string) is a separate repo that makes lata reachable from the cloud, with authentication.
- **[etiqueta](https://github.com/hilosylatas/etiqueta)** (the label) is the page where you check what an agent wants to send, or whose texts it wants to read, and approve it from your phone.

All three are open source, and you can self-host the whole stack. Details are in [docs/design.md](docs/design.md).

## What it does

- `list_messages_since(cursor)`: new messages since the last poll, each seen exactly once, with sender names resolved from Contacts
- `get_conversation(chat)`: recent history for one conversation, for context
- Includes reactions by you or to your messages, since a thumbs up can be an answer. Filters out other people's reactions to each other, and group events, before anything reaches the agent
- `add_filter`, `list_filters`, `remove_filter`: saved rules an agent can create to hide other noise, such as sign-in codes, from `list_messages_since`
- Withholds messages from people who aren't in your contacts, reporting only that they wrote. `allow_sender`, `list_allowed_senders` and `remove_allowed_sender` manage exceptions, and you confirm each new one, on the Mac or [from your phone](docs/configuration.md#approve-from-your-phone)
- `reply`, `send_message`, `send_batch`, `get_send_status`, `cancel_send`: send texts, if you [turn it on](docs/configuration.md#send-texts). Agents can reply once when someone you know writes, and need your approval for anything else unless you allowed the recipient, on the Mac or [from your phone](docs/configuration.md#approve-from-your-phone). Messages' scripting interface reports success whether or not a message was delivered, so lata checks the Messages database before it reports a text as sent

## Get started

1. [Setup](docs/setup.md): install lata and connect an MCP client on your Mac.
2. [Configuration](docs/configuration.md): choose what agents can read, and change settings.
3. [Privacy and security](docs/privacy-and-security.md): what lata does and doesn't protect against.

> [!WARNING]
> - Every incoming text is untrusted input to an AI agent. Think about who can text you before you connect an agent that can act on what it reads.
> - lata needs [access to two folders](docs/setup.md#folder-access), your messages and your contacts. macOS gives that access to the app that launches lata, so it covers everything that app runs.

## Remote access

[hilo](https://github.com/hilosylatas/hilo#readme) makes lata reachable by cloud agents. It starts lata itself, so follow [its setup](https://github.com/hilosylatas/hilo/blob/main/docs/setup.md), then [connect your agents](https://github.com/hilosylatas/hilo/blob/main/docs/connect-agents.md). Remote agents [get less than local ones](docs/privacy-and-security.md#remote-access).

## Contributing

The project is young and the design is still moving. Open an issue before starting anything large. If you're using a coding agent, it should read [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE)

---

Not affiliated with or endorsed by Apple. iMessage is a trademark of Apple Inc.
