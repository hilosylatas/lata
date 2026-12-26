# Setup

This sets up lata for an MCP client on the same Mac. To reach it from the cloud, follow [hilo's setup](https://github.com/hilosylatas/hilo/blob/main/docs/setup.md) instead: hilo starts lata itself.

## Requirements

- A Mac that stays on, logged in, and signed in to Messages
- Node 26 (Homebrew `node@26`)
- Full Disk Access for the app that launches lata (your terminal or MCP client), to read Messages and Contacts

## Install

> [!WARNING]
> Step 2 lets everything run by the app you choose read your protected files, not only lata.

1. In your clone of this repo, run `npm ci`. There is no build step.
2. In System Settings > Privacy & Security > Full Disk Access, enable the app that will launch lata, then restart it.
3. Add lata to your MCP client as a stdio server. For Claude Code:

   ```sh
   claude mcp add lata -- /opt/homebrew/opt/node@26/bin/node --disable-sigusr1 "$PWD/src/server.ts"
   ```

   `--disable-sigusr1` keeps other programs on the Mac from opening a debugger in lata and reading messages through it.

Next, [choose what agents can read](configuration.md).
