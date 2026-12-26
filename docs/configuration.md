# Configuration

## Environment variables

lata is configured with environment variables. All are optional, except where noted.

| Variable | Purpose |
| --- | --- |
| `LATA_ALLOW_CHATS` | Comma-separated chats to include, or `all`. If unset, all are included, except that the scheduled export then exports nothing and remote access doesn't start. |
| `LATA_DENY_CHATS` | Comma-separated chats to hide. Wins over the allow list. |
| `LATA_DEFAULT_COUNTRY_CODE` | Calling code for numbers saved without one. Default `1`. |
| `LATA_UNKNOWN_SENDERS` | `withhold` (default) or `show`. |
| `LATA_ALLOWED_SENDERS_FILE` | Where allowed senders are kept. Default `~/Library/Application Support/lata/allowed-senders.json`. |
| `LATA_FILTERS_FILE` | Where saved filters are kept. Default `~/Library/Application Support/lata/filters.json`. |
| `LATA_CHAT_DB`, `LATA_ADDRESS_BOOK_DIR` | Use other database locations. lata never sends while `LATA_CHAT_DB` is another database. |

These control [sending](#send-texts):

| Variable | Purpose |
| --- | --- |
| `LATA_SEND` | `on` lets agents on this Mac send texts. Default `off`. |
| `LATA_SEND_REPLY_DAYS` | A reply needs no approval this many days after someone you know wrote. Default `7`. |
| `LATA_SEND_PER_HOUR` | How many texts can go out without approval in an hour. More wait for your approval. Default `10`. |
| `LATA_SEND_GAP_SECONDS` | Wait between texts, such as `15` or `10-20`. Default `10-20`. |
| `LATA_SEND_BATCH_SIZE` | Most texts in one batch. Default `100`. |
| `LATA_SEND_PAUSE_AFTER` | Pause a batch after this many texts in a row don't go through. Default `3`. |
| `LATA_ALLOWED_RECIPIENTS_FILE` | Where allowed recipients are kept. Default `~/Library/Application Support/lata/allowed-recipients.json`. |
| `LATA_OUTBOX_FILE` | Where texts wait to be sent. Default `~/Library/Application Support/lata/outbox.db`. |

Only the [scheduled export](scheduled-export.md) uses these:

| Variable | Purpose |
| --- | --- |
| `LATA_EXPORT_DIR` | Full path of the folder to write to. Required, and must exist. |
| `LATA_EXPORT_RETENTION_HOURS` | How long exported files are kept. Default `24`. |
| `LATA_EXPORT_STATE_FILE` | Where the export keeps its cursor. Default `~/Library/Application Support/lata/export-state.json`. |

Only [remote access through hilo](security.md#remote-access) uses these:

| Variable | Purpose |
| --- | --- |
| `LATA_REMOTE_HISTORY_DAYS` | How many days back agents can read, as a whole number up to `36500`. Default `7`. |
| `LATA_REMOTE_CALLS_PER_HOUR` | How many tool calls agents can make in an hour. Default `120`. |

## Choose chats

Entries in `LATA_ALLOW_CHATS` and `LATA_DENY_CHATS` can be a phone number or email, which match only the direct chat with that person, or a `chat_id` from lata's output, which also works for groups. These lists choose chats; within them, unknown senders are still withheld. Denying a direct chat also stops agents from texting that number or email.

## Allow a sender

To allow a sender who isn't in your contacts, ask your agent, or run this on the Mac:

```sh
npm run senders -- allow "+1 555 010 0001"   # also: list, remove
```

## Send texts

Set `LATA_SEND=on` for the MCP client that launches lata. The first time lata sends, macOS asks whether that app may control Messages.

Agents can reply when someone you know has written recently. Anything else needs your approval, and your agent asks you for it if it can. You can also review what is waiting on the Mac:

```sh
npm run outbox -- list
npm run outbox -- approve SEND_ID   # shows every recipient and text first
npm run outbox -- stop              # cancels everything not sent yet, in every batch
```

`show`, `cancel`, `pause` and `resume` also take a `SEND_ID`. Texts go out only while lata is running, so when you close your MCP client, a batch stops after the text being sent, and continues the next time the client starts lata.

To let agents text someone without asking you:

```sh
npm run recipients -- allow "+1 555 010 0001"   # also: list, remove
```
