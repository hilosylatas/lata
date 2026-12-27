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
| `LATA_SEND_PER_HOUR` | How many texts can go out without approval in an hour. After that, the next one waits for your approval, which also [allows this many again](#send-texts). Default `10`. |
| `LATA_SEND_GAP_SECONDS` | Wait between texts, such as `15` or `10-20`. Default `10-20`. |
| `LATA_SEND_BATCH_SIZE` | Most texts in one batch. Default `100`. |
| `LATA_SEND_PAUSE_AFTER` | Pause a batch after this many texts in a row don't go through. Default `3`. |
| `LATA_ALLOWED_RECIPIENTS_FILE` | Where allowed recipients are kept. Default `~/Library/Application Support/lata/allowed-recipients.json`. |
| `LATA_NOTIFY` | Your own number or email, to [approve by text](#approve-by-text). Set it together with `LATA_HILO_HOST`. A paired phone doesn't need either. |
| `LATA_HILO_HOST` | Hostname of your hilo, such as `mac.example.com`. |
| `LATA_APPROVAL_PAGE` | The page that shows what is waiting. Default `https://e.hilosylatas.dev/`. To pair a phone with another one, set it for that command. |
| `LATA_PHONE_FILE` | Where the paired phone is kept. Default `~/Library/Application Support/lata/phone.json`. If you change it, do so for every client that launches lata, for hilo, and for the `phone` command. |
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

Agents can reply when someone you know has written recently. Anything else needs your approval, and your agent asks you for it if it can. Only one request can wait for approval at a time. If your agent needs to send something else, you can deal with the first one, or tell the agent to discard it. You can also review what is waiting on the Mac:

```sh
npm run outbox -- list
npm run outbox -- approve SEND_ID   # shows every recipient and text first
npm run outbox -- stop              # cancels everything not sent yet, in every batch
```

Texts that need no approval are limited to `LATA_SEND_PER_HOUR`. After that, the next one waits for your approval, and approving it lets agents send that many more without asking. You are told so before you approve. Approving anything else allows only what you see, and so does an approval page too old to tell you. To take it back, run `stop`, or `cancel` with that `SEND_ID`.

`show`, `cancel`, `pause` and `resume` also take a `SEND_ID`. Texts go out only while lata is running, so when you close your MCP client, a batch stops after the text being sent, and continues the next time the client starts lata.

### Approve from your phone

This needs [hilo](https://github.com/hilosylatas/hilo), running on this Mac, and an iPhone. On the Mac, run this with the hostname of your hilo:

```sh
npm run phone -- pair mac.example.com   # also: status, test, remove
```

1. Scan the code with the iPhone's camera. On the page that opens, tap **Copy**, then add the page to your Home Screen.
2. Open lata from the Home Screen, and tap **Paste**.
3. Turn on notifications, and create a passkey. A test notification follows.

When something needs your approval, your agent asks you on the Mac first, if it can and there are at most 5 texts. If you don't answer within a minute, or it can't ask, the phone gets a notification. Open it, check every recipient and text, then approve with Face ID or cancel. The app then shows how many texts were sent, and whether any weren't.

This works for every client that launches lata with sending on, without more settings. lata sends at most 5 notifications an hour. Approved texts go out only while lata is running.

A Focus can silence these notifications, so allow lata in its settings if you want them to get through. A paired Apple Watch can show them, but you answer on the phone.

If notifications stop, run `npm run phone -- test`. It says whether you need to pair the phone again. You also need to if your hilo's hostname changes.

One phone can be paired at a time, and pairing another replaces it. If you lose the phone, run `npm run phone -- remove`. Old passkeys stay in your password manager, but lata no longer accepts them.

### Approve by text

Without a paired phone, you can approve by replying to a text. This also needs hilo, and an iPhone that uses the same Apple Account for iMessage as the Mac. Set `LATA_NOTIFY` and `LATA_HILO_HOST` for the MCP client that launches lata.

When something needs your approval, your agent asks you on the Mac first, if it can and there are at most 5 texts. If you don't answer within a minute, or it can't ask, lata texts you a link and a 6-digit code. Open the link to check every recipient and text. Then reply to that text with:

- **the code,** to approve that batch
- **`c`,** to cancel it

lata texts back what it did, or that your reply didn't match anything.

Set both for every client that launches lata with sending on. Otherwise, what a client without them wants to send can be approved only on the Mac.

lata texts you at most 5 times an hour, and reads your reply only while it is running. While this is on, agents can't text your own number or email.

### Allow a recipient

To let agents text someone without asking you:

```sh
npm run recipients -- allow "+1 555 010 0001"   # also: list, remove
```
