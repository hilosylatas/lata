# AGENTS.md

Standing rules for any coding agent working in this repo. Read `docs/design.md` for the why, and `docs/milestones.md` for what to build next.

## What this is

`lata` is the Mac-side half of **Hilos y Latas** ("strings and cans"). It is a macOS daemon which reads the Messages database, and asks the Messages app to send, in order to provide an MCP interface for receiving and sending text messages. `hilo` (a separate repo) is the relay and auth that provides remote access. This repo is open source under the [MIT license](./LICENSE).

## Stack

- TypeScript, ESM, Node 26 (Homebrew `node@26`). Avoid APIs that need a newer Node.
- SQLite via the built-in `node:sqlite`. Avoid adding `better-sqlite3` or other native modules without prior discussion.
- MCP via the official TypeScript SDK (`@modelcontextprotocol/sdk`), over stdio only. Never listen on a socket: any program on the Mac could connect to it.
- Keep dependencies few. Every new dependency needs a one-line justification in the PR or commit message.

## Hard rules

1. **Never write to `chat.db`.** Open it read-only (`?mode=ro` or the equivalent flag). Never modify, vacuum, or lock it for long.
2. **Only `src/send/` may control the Messages app,** and only to send text that has passed `policy.ts` and the outbox. Never retry a send whose result is unclear. Don't add delete, edit, or anything else that changes Messages until a milestone says so. Tests must never reach the real app: use a fake `SendWithMessages`.
3. **Never log message content** at info level or above. Debug logging of bodies must be opt-in and off by default.
4. **Tests use fixtures, not real user data.** Add synthetic `chat.db` fixtures and captured `attributedBody` blobs to `test/fixtures/`. Never commit real messages, phone numbers, or contact names.
5. **Treat message text as untrusted input.** It's going to an LLM. Don't interpret it, execute it, or build commands from it.
6. **Don't trust hilo's front end.** Limits on remote requests belong in `remote.ts` or below it, not in hilo. Never ask for approval through it, or show it requests from the Mac. Only the passkey's signature may approve a send, or allow a sender or recipient, from there.
7. **Only `src/phone/push.ts` may connect to the network,** and only to Apple's push service. Tests must never reach it: use a fake `SendPush`.

## Conventions

- Small, focused modules: `db/` (connection, queries), `decode/` (attributedBody, timestamps), `contacts/`, `tools/` (MCP tool handlers), `send/` (approval rules, outbox, sending and verifying), `phone/` (connecting a phone, notifications, checking the user's answers), `server.ts` (local clients), `remote.ts` (requests from the internet, through hilo).
- Apple timestamps are nanoseconds since 2001-01-01 UTC. Convert at the boundary and return ISO 8601 strings.
- Cursors are opaque strings to clients (base64 of the last `message.ROWID` is fine). Don't leak internal schema in tool outputs.
- What the user reads is in `src/locales/`, as whole sentences with `{{placeholders}}`. A key is the file that uses it, then a name: `t("recipient.missingGroup")` in `recipient.ts`. Give each a note in `notes.json`, follow the [glossary](https://github.com/hilosylatas/.github/blob/main/docs/glossary.md), and add a language to `i18n.ts` only once a fluent speaker has checked it. Text for agents and logs stays in English, in the code.
- If you change what an English text means, change every translation in the same pull request. List each changed translation in its description, so that a fluent speaker can check it.
- etiqueta shows some of the same sentences, and its `test/notes.json` says which. If you change one here, change it there too, in every language.
- Tool outputs are for agents: compact JSON, stable field names, no decorative text.

## Commands

- Install: `npm ci`
- Test: `npm test`
- Typecheck: `npm run typecheck`
- Lint and check formatting: `npm run lint` (fix with `npm run format`)
- Run locally: `npm run dev`
- List a translation to check: `npm run translations -- es`

## When unsure

Stop and ask rather than guessing, especially about anything touching Full Disk Access, the Messages app, or a user's data.
