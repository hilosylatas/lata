# Configuration

## Environment variables

`lata` is configured with environment variables. All are optional, except where noted.

| Variable | Purpose |
| --- | --- |
| `LATA_ALLOW_CHATS` | Comma-separated chats to include, or `all`. If unset, all are included, except that the scheduled export then exports nothing and remote access doesn't start. |
| `LATA_DENY_CHATS` | Comma-separated chats to hide. Wins over the allow list. |
| `LATA_DEFAULT_COUNTRY_CODE` | Calling code for numbers saved without one. Default `1`. Start a number that includes its calling code with `+`, because without it some are misread. Set it everywhere that `lata` runs: for each client that launches it, for `hilo`, for the scheduled export, and for the `senders`, `recipients` and `outbox` commands. Otherwise a number can be read differently there, so that `LATA_DENY_CHATS` doesn't match its chat. |
| `LATA_LANGUAGE` | The language of the questions, previews, tool titles and `hilo` sign-in pages that you see, as a tag: English (`en`), Spanish (`es`), French (`fr`) or Simplified Chinese (`zh-Hans`). Default is the first of your Mac's languages that `lata` has, or else English. Set it for each client that launches `lata`, in `hilo`'s LaunchAgent, and for the commands below. A change takes effect when `lata` starts again. |
| `LATA_UNKNOWN_SENDERS` | `withhold` (default) or `show`. |
| `LATA_ALLOWED_SENDERS_FILE` | Where allowed senders are kept. Default `~/Library/Application Support/lata/allowed-senders.json`. If you change it, do so for every client that launches `lata`, for `hilo`, and for the `senders` command. What you allow on your phone is saved in `hilo`'s. |
| `LATA_FILTERS_FILE` | Where saved filters are kept. Default `~/Library/Application Support/lata/filters.json`. |
| `LATA_CHAT_DB`, `LATA_ADDRESS_BOOK_DIR` | Use other database locations. `lata` never sends while `LATA_CHAT_DB` is another database. |

These control [sending](#send-texts):

| Variable | Purpose |
| --- | --- |
| `LATA_SEND` | `on` lets agents send texts. Set it separately for each MCP client on this Mac, and [for `hilo`](#let-cloud-agents-send). Default `off`. |
| `LATA_SEND_REPLY_DAYS` | Agents can reply without approval this many days after someone you know wrote. Default `7`. |
| `LATA_SEND_PER_HOUR` | How many texts can go out without approval in an hour. After that, the next one waits for your approval, which also [allows this many again](#send-texts). Default `10`. |
| `LATA_SEND_GAP_SECONDS` | Wait between texts, such as `15` or `10-20`. Default `10-20`. |
| `LATA_SEND_BATCH_SIZE` | Most texts in one batch. Default `100`. |
| `LATA_SEND_PAUSE_AFTER` | Pause a batch after this many texts in a row don't go through. Default `3`. |
| `LATA_ALLOWED_RECIPIENTS_FILE` | Where allowed recipients are kept. Default `~/Library/Application Support/lata/allowed-recipients.json`. If you change it, do so for every client that launches `lata`, for `hilo`, and for the `recipients` command. Whom you allow on your phone is saved in `hilo`'s. |
| `LATA_ALLOW_GROUP_RECIPIENTS` | `on` lets you [allow a group](#allow-a-recipient) when you approve a text on your phone. Default `off`. |
| `LATA_ALLOW_UNKNOWN_RECIPIENTS` | The same for someone who isn't in Contacts. Default `off`. |
| `LATA_APPROVAL_PAGE` | The page that shows what is waiting. Default `https://e.hilosylatas.dev/`. To connect a phone with another one, set it for that command. |
| `LATA_PHONE_FILE` | Where the connected phone is kept. Default `~/Library/Application Support/lata/phone.json`. If you change it, do so for every client that launches `lata`, for `hilo`, and for the `phone` command. |
| `LATA_OUTBOX_FILE` | Where texts wait to be sent. Default `~/Library/Application Support/lata/outbox.db`. |

Only the [scheduled export](scheduled-export.md) uses these:

| Variable | Purpose |
| --- | --- |
| `LATA_EXPORT_DIR` | Full path of the folder to write to. Required, and must exist. |
| `LATA_EXPORT_RETENTION_HOURS` | How long exported files are kept. Default `24`. |
| `LATA_EXPORT_STATE_FILE` | Where the export keeps its cursor. Default `~/Library/Application Support/lata/export-state.json`. |

Only [remote access through `hilo`](privacy-and-security.md#remote-access) uses these:

| Variable | Purpose |
| --- | --- |
| `LATA_REMOTE_HISTORY_DAYS` | How many days back agents can read, as a whole number up to `36500`. Default `7`. |
| `LATA_REMOTE_CALLS_PER_HOUR` | How many tool calls agents can make in an hour. Default `120`. |
| `LATA_REMOTE_HOST` | The hostname that `hilo` serves. `hilo` sets this itself. |

## Turn remote access on or off

Agents that connect through [`hilo`](https://github.com/hilosylatas/hilo) can use `lata` only while remote access is on. It is off until you turn it on, in the `hilo` folder:

```sh
npm run access -- resume
```

It applies only to the hostname in `HILO_HOST`, and ends access through any other. That command first [checks for certificates](https://github.com/hilosylatas/hilo/blob/main/docs/privacy-and-security.md#checking-for-other-certificates) that someone could use to intercept the connection. To pause access, run this in the `lata` folder:

```sh
npm run remote -- pause    # also: status
```

Agents are then refused at once, and what they asked to send and hasn't gone out is cancelled. So are their requests to [allow a sender](#allow-a-sender). They stay connected to `hilo`, so they can go on once you resume. It doesn't affect agents on the Mac. Both commands show which file they changed. `pause` cancels texts in the outbox that it shows. `hilo`'s `lata` also checks before each text that it sends and each answer from your phone, and cancels what is left in its own outbox, so it doesn't matter if only `hilo` has `LATA_OUTBOX_FILE`. If you set `LATA_CHAT_DB` for `hilo`, set it for them too, or they change the file of another `lata`. To end their access instead, [revoke it in `hilo`](https://github.com/hilosylatas/hilo/blob/main/docs/connect-agents.md).

If `hilo` finds a certificate that your Mac didn't request, `lata` shows a warning on the Mac with a **Pause access** button, at most three times a day.

## Choose chats

Entries in `LATA_ALLOW_CHATS` and `LATA_DENY_CHATS` can be
- a phone number or email, which match only the direct chat with that person
- or a `chat_id` from lata's output, which also works for groups

These lists choose chats; within them, unknown senders are still withheld. Denying a direct chat also stops agents from texting that number or email.

## Allow a sender

To allow a sender who isn't in your contacts, ask your agent, or run this on the Mac:

```sh
npm run senders -- allow "+1 555 010 0001"   # also: list, remove
```

It can be a phone number with its area code, an email or a short code. For a sender that has a name instead of a number, add the name to a contact, as its phone number.

Agents can then read that sender's texts, including those already received. If [sending](#send-texts) is on, they can also reply to a message from them without asking you.

If an agent asks for this, you confirm it on the Mac or, if you [connected one](#approve-from-your-phone), on your phone. Agents that connect through [`hilo`](https://github.com/hilosylatas/hilo) can ask only on your phone, and only about someone who wrote recently. If you tap **Don't allow**, agents can't ask about that sender again for a day.

If the phone can't open a request, or you want it out of the way, run `npm run senders -- cancel`. That allows nobody, and agents can ask again.

## Send texts

Set `LATA_SEND=on` for the MCP client that launches `lata`. The first time `lata` sends, macOS asks whether that app may control Messages.

Agents can reply once after someone you know has written, unless you or an agent already answered. That needs no approval, but further texts do until they write again, and so does starting a conversation. Your agent asks you if it can. To let agents text someone at any time without asking, run this on the Mac:

```sh
npm run recipients -- allow "+1 555 010 0001"   # also: list, remove
```

The hourly limit still applies to them. Only one request can wait for approval at a time. If your agent needs to send something else, you can deal with the first one, or tell the agent to discard it. You can also review what is waiting on the Mac:

```sh
npm run outbox -- list
npm run outbox -- approve SEND_ID   # shows every recipient and text first
npm run outbox -- stop              # cancels everything not sent yet, in every batch
```

Texts that need no approval are limited to `LATA_SEND_PER_HOUR`. After that, the next one waits for your approval, and approving it lets agents send that many more without asking. You are told so before you approve. Approving anything else allows only what you see, unless you also [allow the recipient](#allow-a-recipient), and so does an approval page too old to tell you. To take it back, run `stop`, or `cancel` with that `SEND_ID`.

`show`, `cancel`, `pause` and `resume` also take a `SEND_ID`. Texts go out only while a `lata` with sending on is running, and only one sends at a time. If you let cloud agents send, that is `hilo`'s, also for agents on the Mac. Otherwise it is an MCP client's: when you close it, a batch stops after the text being sent, and continues once another client runs `lata`.

### Let cloud agents send

Agents that connect through [`hilo`](https://github.com/hilosylatas/hilo) can send too, if you turn it on for them. Read [what that risks](privacy-and-security.md#remote-access) first.

1. In `hilo`'s LaunchAgent, add `LATA_SEND` with the value `on`. The other sending settings work there too, such as a lower `LATA_SEND_PER_HOUR`.
2. [Load it again](https://github.com/hilosylatas/hilo/blob/main/docs/setup.md). Restarting `hilo` isn't enough for a changed setting.
3. The first time `lata` sends, macOS asks whether Node may control Messages, so be at the Mac for that. If nobody answers, that text ends as `unconfirmed` and isn't sent again. If Node isn't allowed, the send pauses. So does what agents on the Mac send, even if their own app is allowed, because `hilo`'s `lata sends for them too. Allow it in System Settings > Privacy & Security > Automation, then run `npm run outbox -- resume SEND_ID`, or restart `hilo`.

To turn it off, remove `LATA_SEND` and load the LaunchAgent again. When `hilo`'s `lata` starts, it cancels what cloud agents asked for and hasn't gone out yet.

The rules are the same as on the Mac, including allowed recipients, and the hourly count is shared. The gap between texts and the pause after failures are those in the LaunchAgent, for all texts. But a cloud agent never asks you itself: your [phone](#approve-from-your-phone) gets a notification right away, or you approve with the `outbox` command.

Cloud agents can check, cancel and replace only what came through `hilo`. If a request from the Mac is waiting for your approval, they are told to try again later. Agents on the Mac see all requests.

### Approve from your phone

This needs [`hilo`](https://github.com/hilosylatas/hilo), running on this Mac, and an iPhone. On the Mac, run this with the hostname of your `hilo`:

```sh
npm run phone -- connect mac.example.com   # also: status, test, remove
```

1. Scan the code with the iPhone's camera. On the page that opens, tap **Copy**, then add the page to your Home Screen.
2. Open `lata` from the Home Screen, and tap **Paste**.
3. Turn on notifications, and create a passkey.
4. The phone shows a confirmation code. Type it on the Mac, where the command is waiting. A test notification follows.

If the command says that another phone used the QR code too, type only the code on your own phone. After 3 wrong codes, or 15 minutes, you need a new QR code. A phone that was connected before stays connected until you type the new one's code. If the command says that the QR code replaces the key for notifications, finish connecting: if you stop halfway with that same phone, it may not get notifications until you connect it again.

The code comes in a notification. If it doesn't arrive, check that the Mac is online, and ask for it again on the phone. If the phone says that your Mac didn't accept the QR code, `hilo` may still be running an older `lata`, so restart it.

When something needs your approval, your agent asks you on the Mac first, if it can and there are at most 5 texts. If you don't answer within a minute, or it can't ask, the phone gets a notification. Open it, check every recipient and text, then approve with Face ID or cancel. The app then shows how many texts were sent, and whether any weren't.

The phone also asks you when an agent wants to [allow a sender](#allow-a-sender). It shows who that is, how often they wrote and when, but not what they wrote. If a text comes to need your approval before you answer, that takes its place, and the agent can ask again later.

This works for every client that launches `lata`, without more settings. Texts also need sending to be on. `lata` sends at most 5 notifications an hour. Approved texts go out only while lata is running.

A Focus can silence these notifications, so allow `lata` in its settings if you want them to get through. A paired Apple Watch can show them, but you answer on the phone.

If notifications stop, run `npm run phone -- test`. If it says that it sent one and nothing arrives, check the phone's settings, or connect the phone again. You also need to connect it again if your `hilo`'s hostname changes.

The app's settings show whose account the phone is connected to: the name, numbers and emails on your own card in Contacts (**Card > Make This My Card**). They travel only in the test notification, so run `npm run phone -- test` after you change the card, or if the app doesn't show them.

You can disconnect the phone in the app's settings while the Mac is on and `hilo` is running. A phone that was connected before the app could do this needs `npm run phone -- test` first. One phone can be connected at a time, and connecting another replaces it. If you lose the phone, run `npm run phone -- remove`. Old passkeys stay in your password manager, but `lata` no longer accepts them.

#### Another phone was connected

When you connect a new phone, the one from before says **Your Mac connected another phone**. So does any other phone that was showing a code. If you didn't mean to connect that phone, do this on the Mac:

1. Run `npm run phone -- remove`. That phone can't approve anything from then on. If no phone is connected any more, go on with the next step, because that phone may have approved something before.
2. Run `npm run outbox -- stop`. It cancels every text that hasn't been sent yet, because that phone may have approved some.
3. Run `npm run senders -- list` and `npm run recipients -- list`, and remove anyone you didn't allow. Removing the phone doesn't undo that. If you removed anyone, run `npm run outbox -- stop` again, because agents could text them until then.
4. Connect your own phone again, with a new QR code.

### Allow a recipient

To let agents text someone without asking you:

```sh
npm run recipients -- allow "+1 555 010 0001"   # also: list, remove
```

You can also do this on your phone, when you approve a text to one person: check **Don't ask me again when sending messages to** them. It isn't there for a batch, or for a text that waits only because of the hourly limit.

It covers only the number or email that the text is for. Every agent can then text it, including those that connect through `hilo`, up to the hourly limit.

Two settings add that checkbox for more recipients. Set them for each client that launches `lata`, and in `hilo`'s LaunchAgent for cloud agents:

- `LATA_ALLOW_GROUP_RECIPIENTS=on` for groups. Agents can then text the group, even if someone new joins, but not its members one by one.
- `LATA_ALLOW_UNKNOWN_RECIPIENTS=on` for people who aren't in Contacts.

Turning one off doesn't remove anyone you allowed. To do that, run `npm run recipients -- remove` with the number, email or, for a group, the ID that `list` shows.
