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
| `LATA_CHAT_DB`, `LATA_ADDRESS_BOOK_DIR` | Use other database locations. |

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

Entries in `LATA_ALLOW_CHATS` and `LATA_DENY_CHATS` can be a phone number or email, which match only the direct chat with that person, or a `chat_id` from lata's output, which also works for groups. These lists choose chats; within them, unknown senders are still withheld.

## Allow a sender

To allow a sender who isn't in your contacts, ask your agent, or run this on the Mac:

```sh
npm run senders -- allow "+1 555 010 0001"   # also: list, remove
```
