# Setup

This sets up lata for an MCP client on the same Mac. To reach it from the cloud, follow [hilo's setup](https://github.com/hilosylatas/hilo/blob/main/docs/setup.md) instead: hilo starts lata itself.

## Requirements

- A Mac that stays on, logged in, and signed in to Messages
- Node 26 (Homebrew `node@26`)
- [Access to two folders](#folder-access) for the app that launches lata (your terminal or MCP client)

## Folder access

macOS protects your messages and contacts. lata needs access to these folders, and only reads them:

| Folder | Why |
| --- | --- |
| `~/Library/Messages` | Your messages |
| `~/Library/Application Support/AddressBook` | Contacts, for sender names and to recognize unknown senders |

If your clone of lata is in a protected place, such as Documents, the app needs access to that folder too.

You grant access in System Settings > Privacy & Security > Full Disk Access. Despite the name, macOS 27.3 lets you choose folders there. If your version doesn't, lata works with Full Disk Access, but that covers far more than it needs.

> [!WARNING]
> Access belongs to the app that launches lata, so everything that app runs can read these folders, not only lata.

## Sending

To let agents send, turn on [`LATA_SEND`](configuration.md#send-texts). macOS then asks once whether the app that launches lata may control Messages. If you said no, change it in System Settings > Privacy & Security > Automation. For agents that connect through hilo, turn it on [in hilo's LaunchAgent](configuration.md#let-cloud-agents-send) instead, where that app is Node. You can also [approve from your phone](configuration.md#approve-from-your-phone).

## Install

1. In your clone of this repo, run `npm ci`. There is no build step.
2. Give the app that will launch lata [access to the folders above](#folder-access), then restart it.
3. Add lata to your MCP client as a stdio server. For Claude Code:

   ```sh
   claude mcp add lata -- /opt/homebrew/opt/node@26/bin/node --disable-sigusr1 "$PWD/src/server.ts"
   ```

   `--disable-sigusr1` keeps other programs on the Mac from opening a debugger in lata and reading messages through it.

Next, [choose what agents can read](configuration.md).
