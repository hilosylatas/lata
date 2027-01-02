# Design

## Goal

Allow AI agents -- especially cloud agents that poll -- discover work that arrives by text message. The target is iMessage, SMS, and RCS formats, including mixed groups with Android users.

## Architecture

```mermaid
flowchart TD
    agent["Cloud agent<br/>(MCP client)"]
    relay["<b>hilo relay</b><br/>public server, can't decrypt"]

    subgraph mac["Always-on Mac"]
        front["<b>hilo front end</b><br/>TLS + sign-in, sandboxed"]
        lata["<b>lata</b><br/>daemon (this repo)"]
        db[("chat.db")]
        contacts[("Contacts")]
    end

    agent -- "HTTPS + OAuth" --> relay
    relay -- "same encrypted traffic, over<br/>connections the Mac opened" --> front
    front -- "private pipe" --> lata
    lata -. "read-only" .-> db
    lata -. "read-only" .-> contacts
```

Requests flow from the agent through hilo to lata, but the Mac opens every connection to the relay, so nothing on the Mac listens on the public internet.

- **lata** (the can): reads Messages data and exposes MCP tools. For remote access, hilo's launcher starts it from a LaunchAgent in the logged-in user's session.
- **hilo** (the string): makes lata reachable from the cloud. [Its own repo](https://github.com/hilosylatas/hilo), also open source, with three parts:
  - The **relay** is a public server. It forwards encrypted connections by hostname and has no key to decrypt them.
  - The **front end** runs on the Mac, in a sandbox that can't read Messages. It ends TLS, signs the user in, and passes only authorized requests to lata.
  - The **launcher** runs on the Mac. It starts lata and the front end, and joins them with a pipe. It has no network code.
- The protocol between the relay and the Mac is a public, versioned interface. Anyone should be able to self-host the whole stack.

## Read path

### Cursor-based discovery

The primary tool is `list_messages_since(cursor)`. It returns new messages plus a next cursor based on `message.ROWID`.

A user glancing at messages on their phone marks messages as read, so we would lose the opportunity to review and create tasks from them. The client keeps the cursor, so nothing is skipped or double-counted across polls.

- A first call without a cursor starts from now: it returns a cursor and no messages.
- Messages the user sent are included and flagged, so an agent can tell what has already been answered.
- ROWID is arrival order, not date order, because iCloud sync adds old messages late. `get_conversation` sorts by date instead.
- Messages with no chat link are treated as deleted by the user and omitted. If one is less than a minute old, the page stops before it in case the link hasn't been written yet.
- Known limits: a later edit is not reported again, because the ROWID doesn't change. A message scheduled with Send Later is returned when it is first written, marked `scheduled`, and later polls don't report when it actually sends.

### attributedBody decoding

On modern macOS most message text lives only in the `attributedBody` column (an NSArchiver typedstream blob) -- i.e., `text` is usually empty. We decode `attributedBody` first and fall back to `text`.

### Server-side filtering

Polling agents pay for every token. Filter on the Mac before returning:

- omit reactions between other people, and return the ones that may be an answer (see below)
- omit delivery and read-receipt noise
- optional allow and deny lists of chats, set by the user in lata's configuration
- saved filters, created by agents through MCP tools

### Reactions

A thumbs up can answer a question, so both tools return reactions by the user and reactions to the user's messages. Other people's reactions to each other are only counted, because a busy group would flood the agent. This misses some useful cases, such as several people agreeing to someone else's plan.

- Each reaction is its own entry, with the emoji and the ID and start of the original message, which may have come in an earlier poll. Messages stores reactions from SMS and RCS the same way. A few arrive as ordinary texts (`Liked "..."`), and are returned as such.
- Taking a reaction back deletes its row and adds a new one (checked on macOS 27.3), so a later poll reports it as `removed`. If both happen between two polls, only the removal is seen. Changing a reaction also replaces its row, so the latest one counts.
- The original's text is left out if its sender is unknown or it is past the history limit for remote requests. Messages also puts a quote of the original in the reaction's own text, so lata never returns that.
- A reaction is omitted if its original is missing or in a different chat, which could be one the user has hidden.
- Unknown senders' reactions to the user are counted in `withheld`, like their messages.
- Saved filters on a sender or chat hide reactions too. Filters with a text or number condition never do, because a reaction has no text of its own. If a filter hides the original, the reaction is still returned but without the original's text, so a thumbs up on a sign-in code doesn't send the code. This uses the filters in place at the time of the poll. `get_conversation` ignores filters here too.

### Saved filters

Saved filters exist because wording can't be hardcoded: sign-in codes and other noise vary by company and language. An agent adds rules from what it sees, combining sender, chat, plain phrases and number length. There are no regular expressions, because a bad one could hang the server. Filters are stored on the Mac in a JSON file and apply to `list_messages_since` for every client. `get_conversation` ignores them, so a message hidden by mistake can still be found, and each poll reports how many messages each filter hid.

Saved filters reduce noise; they are not a security boundary. An agent can change them, and a malicious text could try to persuade it to. Unknown senders (below) and the chat allow and deny lists are the controls outside the agent's reach.

### Unknown senders

Anyone can text this Mac, so by default agents see only messages from people in Contacts and senders the user has allowed. For everyone else, both tools report the handle, chat, count and time in `withheld`, but never the text. This applies to each sender, so a stranger in a group is withheld while contacts in it are not. Any member can rename a group, even one who then leaves, so a group's custom name is shown only if its latest rename is on record from a known sender; otherwise lata lists the participants. Messages records the user's own renames with no sender (and without `is_from_me`), so those are trusted too.

`allow_sender` asks the user to confirm through the MCP client (elicitation), so the model can't approve it. If the client can't ask, or nobody answers within a minute, lata asks [on the connected phone](#allow-a-sender-from-a-phone). Without a phone, the agent gets a refusal and a command for the user to run on the Mac. An agent that can run commands on the Mac could bypass this, so don't give one that access.

Only a whole phone number, a plain email or a short code can be allowed. Hidden or lookalike characters could pass one address off as another. Some businesses text under a name instead of a number, but in many countries anyone can use any name. To read those, the user can add the name to a contact as its phone number.

An allowed sender also counts as someone the user knows for [replies](#approval), and the user is told so before they allow one, even if sending is off, because it can be turned on later. If any Contacts account hasn't been read since lata started, the tools fail rather than treat everyone as unknown and move the cursor past them.

This narrows who can attempt prompt injection; it doesn't prevent it. Numbers can be spoofed, contacts' phones can be compromised, and people forward things. The agent's own permissions are the main defense.

### Contacts

Resolve handles (phone numbers or emails) to names from the local AddressBook database, read-only. Normalize phone numbers before matching.

### Scheduled export (experiment)

Without hilo, `src/export-cli.ts` can write new messages to a synced folder for a cloud agent to read ([setup](scheduled-export.md)). It uses the same read path as `list_messages_since`, but is stricter: it needs an explicit chat list, or an explicit `all`, and always withholds unknown senders. The sync service can read what it writes, which goes against the goal below that a relay can't. It exists to find out whether scheduled polling is useful, and may be removed after that.

## Send path

Agents can send when the user turns it on, separately for each client on the Mac and for hilo. What this says about Messages comes from live tests on macOS 27.3, plus counts of past sends.

### Sending

- lata asks Messages to send, through `osascript`. The text goes in through stdin, because other programs can see a command's arguments.
- **Permission:** macOS asks once whether the app that launched lata may control Messages (Automation). When a LaunchAgent starts it, that app is Node, so other programs that run that Node could send too. After that, sending works with the screen locked.
- **One person** is addressed by number or email, on a chosen service. Addressing a direct chat by its ID also works, but Messages then picks the service, apparently the last one used.
- **A group** can only be addressed by its chat ID. Several groups can share a name and even the same members, so approval must show more than the name.
- Asking for SMS lets Messages use RCS if it can. There is no need to choose between them.

### Verifying

`osascript` reports success whether or not a message is delivered, so lata checks chat.db: it notes the last row before sending, then looks for a new outgoing row with the same text in the right chat. The row usually appears within a second. A long text with emoji and a link is still one row.

| Row shows | Meaning |
| --- | --- |
| `is_delivered` | Delivered, even if an error appears later |
| `is_sent`, no error | Sent. A group text or SMS may never be marked delivered |
| An error, and neither sent nor delivered | Failed. A failed iMessage usually has error 22 |
| Anything else | Unclear |

- **Only a definite failure is retried,** once, as SMS/RCS, and only for a phone number. Retrying an unclear result could text someone twice. So could retrying later, because the user can have Messages try a failed text again. If lata stops, the user pauses the text, or SMS can't be tried right away, it ends as failed.
- **Messages can wrongly report a failure.** Two texts forced to SMS for an iPhone user arrived as RCS and were marked delivered. Exactly three minutes later, Messages marked them "Not Delivered" (error 4). Trying iMessage first avoids this case.
- **Not detectable:** a landline or invalid number can look sent.
- A chat's own service label can be out of date: a group labelled RCS sent by iMessage. Use the message's.

### Approval

A text could try to talk an agent into sending something, so the agent doesn't decide who it can text.

- **Replies** have a tool of their own, `reply`, which never needs approval below the hourly limit. It works only in a chat where a contact or allowed sender wrote in the last 7 days (for a remote agent, never longer ago than it can read), and where neither the user nor an agent has written since. So each text, or run of texts, gets one reply. Otherwise `reply` is refused, and the agent can ask to send with `send_message`. With one tool for both, any recent text would let an agent write about anything, any number of times. The outbox notes which message a reply answers, and refuses another while any text to that chat is on its way, because chat.db doesn't show those yet. One that only waits for approval doesn't count, because refusing would tell a remote agent about it. Reactions don't count, and a stranger's text never does, even with `LATA_UNKNOWN_SENDERS=show`. Nor does one from the user's own number or email, because what lata sends there comes back as received, and an agent could go on answering itself.
- **Everything else** needs approval, also to someone who wrote recently, unless every person in the conversation is an allowed recipient. Those can get any number of texts, up to the hourly limit. That list is separate from allowed senders, and only the user can change it, on the Mac or [when approving a text on their phone](#allow-a-recipient-while-approving). It can also have groups.
- **A batch** goes out without approval only if every recipient is allowed. Otherwise the user approves all of it once.
- **What a reply says isn't checked.** A text that tricks an agent could get back what the agent read in other chats. One reply per text limits how much, but only limiting what the agent can read prevents it.
- **An hourly limit** applies to texts sent without approval. Texts that haven't gone out yet count too, however old, so that a backlog can't go out all at once. Extra ones wait for approval instead of being refused. Approving one that waited only for this starts a new count, because asking once per count is enough to notice an agent that was tricked, while asking for every text would stall an ordinary conversation.
  - The user is told how many more texts that allows, wherever they approve. Approving anything else allows only what the user sees, unless they also allow the recipient. So does a page too old to say it, such as a self-hosted copy: the app proves with the batch's key that it told the user, and without that proof, lata starts no new count.
  - Stopping everything, or cancelling the request that started the count, makes the earlier texts count again. The number the user was told still applies to every client for the rest of that hour, so that an agent can't get a higher limit by cancelling.
  - Every client that shares the outbox shares the count. Each can have its own limit, but for an hour after such an approval, none can send more than the number the user was told.
  - With 5 requests an hour to the phone, approving every one there allows at most about 65 single texts an hour at the default of 10.
- **Only one request can wait for approval at a time.** Another gets an error that names it. The user can deal with the first one, or have the agent submit the new one again with `replaces`, which cancels the first. Naming it means that an agent can't discard something it doesn't know about. Whatever needs no approval still goes out.
- The user sees each recipient's name and number, a group's members, and the exact text. Invisible characters are refused, except where emoji or a script needs them, and each line of a text is marked, so that a text can't hide something or pass for another recipient.
- **A group's members are saved with the request,** and compared with the current ones just before sending. If someone has joined, that text isn't sent, and the rest of the batch goes on. Someone leaving changes nothing. lata knows only the members that Messages on the Mac has recorded, so someone who joined moments ago can be missed.

### Remote agents

Agents that come through hilo get the same tools and rules, with some differences:

- **They are never asked to pass on a question to the user.** On the Mac, lata asks through the MCP client. Here the answer would come back through hilo, which lata doesn't trust with approvals. So the user is asked on the phone at once.
- **They reach only requests that came through hilo.** The outbox marks those. A request from the Mac looks the same as a missing one, and if it is in the way, the agent learns only that something is waiting. Otherwise its ID would let a remote agent see who it is for, even in a chat that isn't shared, and cancel it. Remote agents' request IDs are kept apart from the Mac's for the same reason. lata can't tell remote agents from each other, and couldn't trust hilo to say, so they share one view.
- **A chat with nothing recent looks missing,** as when reading, because chat IDs can be guessed.
- **Each call gets an answer within about 20 seconds,** even if the notification takes longer, because hilo gives up after 30.
- hilo refuses a call over 64 KB, before anything is sent. That is enough for a full batch of ordinary texts, so an agent has to split only an unusual one.

### Pausing remote access

Someone who gets a certificate for hilo's hostname could intercept what agents read and send, and steal their access tokens. hilo looks for such certificates. lata alerts the user and can pause access, because it is the part that enforces limits.

- **lata saves the permission, not the pause.** Agents get access only if a valid file says that it is on, so a file that gets lost or damaged can't end a pause. lata can't tell an upgrade from a lost file, so it never turns access on by itself.
- **Pausing, not revoking.** The user doesn't know yet whether the alert is real. After a false alarm, agents carry on without being approved again.
- **The permission is for one hostname,** the one whose certificates were checked. Otherwise, running the command with the settings of a test hostname would turn on access for the real one. hilo's launcher tells lata which hostname it serves, in `LATA_REMOTE_HOST`. It runs outside the sandbox, so someone who broke into the front end can't change that. An older hilo doesn't set it, so its agents get no access.
- **Only hilo's `npm run access -- resume` turns access on.** hilo's records show whether a certificate could have been used to intercept it. If so, that command first resets access, because tokens could have been stolen. lata's part of it is a separate program, `src/resume-remote.ts`, described below.
- **Pausing saves "off" first, then cancels remote requests.** A request is added only after checking the permission under the outbox's lock, so one that is already under way can't slip in between. That includes requests to allow a sender, because approving one would outlast the pause. The command that pauses could have another outbox than hilo's lata, so that lata also checks the permission before it takes each text or an answer from the phone, and cancels what is left in its own. Only a text that it has already taken can still go out. Each time access is turned on, it gets a new ID, and remote requests are saved with it. No lata takes a remote text unless its ID is the current one, also a lata on the Mac that shares the outbox. So a pause holds for what came before it, however short it was, whichever lata noticed it, and whatever the clock says.
- **hilo's alert has no details.** lata would have to limit alerts anyway, because someone who broke into the front end could send many. Showing details from hilo would let them choose what the user reads.
- **The alert is a dialog from `osascript`,** which appears in front of other windows, needs no permission, and controls no app. It closes when lata stops, even if it is killed, because nothing would listen to its buttons. If the user hadn't answered it, the next lata shows it again. That counts toward the three a day, because someone who broke into the front end could make lata restart. lata tells hilo whether it opened, so that hilo can try again.

hilo and lata are released separately, so hilo relies on these:

| | What hilo passes | What lata returns |
| --- | --- | --- |
| `src/resume-remote.ts` | The arguments `--certificates-checked` and the hostname, with the `LATA_` settings. The first prevents mistakes, not a rogue program on the Mac | Exit code 0 only if access is on. stdout is then the path of the file that says so, and nothing else. Otherwise stderr says why. Any other arguments change nothing and give exit code 2, so that a newer hilo finds out that lata is too old. If the program is missing, lata can't pause access yet |
| `src/remote-cli.ts` | The argument `pause`, with the `LATA_` settings, before hilo resets access | Exit code 0 only if access is off and what remote agents asked for is cancelled. stdout then has lines that start with `File: ` and `Outbox: `, which hilo shows. Otherwise stderr says why, and access may be off |
| `certificates/alert`, a request over the pipe | Nothing. Parameters are ignored | `{ "alerted": true }` only if the user was alerted. An older lata returns an error |

### Approval from a phone

The user can also approve on a phone, in an app that they connect to lata. hilo carries what is waiting, encrypted, and a separate page shows it.

- **hilo doesn't serve that page,** because lata doesn't trust hilo's front end. Otherwise someone who broke into it could show one batch and have another approved, whatever the user signed with, because a passkey prompt can't show what is being signed.
- **A batch's ID is the hash of the encrypted batch,** so the front end can't swap it, even if it learns the key. The key keeps the front end from reading what is waiting.
- **Recipients are sent in parts,** so that the page can show each name and number apart. In one line, names in Hebrew or Arabic can put a number next to the wrong person.
- **A batch that doesn't fit on the screen can't be approved there,** also if it stops fitting while the user is asked for their passkey.
- At most 5 requests an hour reach the phone, so that an agent can't flood the user. That includes [senders to allow](#allow-a-sender-from-a-phone). The rest can be approved on the Mac.

#### In the app

The app is the approval page ([etiqueta](https://github.com/hilosylatas/etiqueta)), added to the Home Screen of an iPhone.

1. lata encrypts the recipients and texts with a new key, and sends a notification straight to the phone's push service. The notification holds hilo's hostname, the batch's ID and the key, and is itself encrypted to the phone.
2. The app gets the encrypted batch from hilo by its ID, checks it, decrypts it and shows it.
3. The user approves with a passkey (Face ID), or cancels. hilo carries the answer to lata, which checks it.

- **The signature covers the batch's ID,** so it approves exactly what the app showed. lata also checks that it was made on the approval page's own site, not inside another site's page, and that the phone checked who the user is. Because the passkey belongs to that site, hilo can't ask for it.
- **Cancelling takes no passkey,** only a proof made with the batch's key. hilo doesn't have the key, so it can't cancel and make it look like the user's choice.
- **lata signs its results.** "Approved" and "Cancelled" come with a proof made from the batch's key. Without it, the app says only that the answer may have gone through. Otherwise hilo's front end could say "Cancelled" for a batch that is still waiting. It can still say falsely that an answer failed or that nothing is waiting, which looks the same as losing the answer.
- **The app follows what the user approved.** While that is on the screen, it asks lata every 4 seconds how many texts were sent, and says so if any weren't, because the user may be away from the Mac. The question and lata's reply have proofs too, and each reply is only for that question, so hilo can't repeat an old one. The reply holds counts only. The app keeps none of this, because lata has the record and the agent can ask for it. This has a limit of its own, and works for about a week after the approval.
- **A lost reply isn't a failure.** If hilo sent lata an answer but got no reply, the app says that it may have gone through, so that the user doesn't have the texts sent twice. Trying again is safe, because lata takes only the first answer.
- **Only the connected phone can answer.** Once a phone is removed or replaced, it can't get, approve or cancel what was sent to it.
- **An answer counts once,** and only while that batch is waiting. One about a batch that was replaced does nothing.
- **Connecting a phone uses a secret in a QR code** on the Mac, valid for 15 minutes. The phone sends its push address and its passkey's public key, encrypted with that secret, so hilo can't read them. Others may see the QR code too, so this only makes the phone a candidate, which can't do anything yet. At most 5 can wait.
- **The user types a code from the phone on the Mac.** Each candidate gets a random code of its own, and lata connects the one whose code is typed. The phone shows it and not the Mac, because whoever sees the QR code could also see a code next to it. The user types it, because people say yes to "Do these match?" without looking. After 3 wrong codes, the user has to start again.
- **The code comes in a notification,** which is encrypted to that phone and signed with a key that the QR code vouches for. Someone who saw the QR code and controls hilo's front end could put their passkey in place of the phone's, so the notification also names the passkey, and the app shows the code only if that is its own. The notification that others may see on the screen doesn't have the code.
- **Only the command that the user started knows the codes.** It makes, sends and checks them, and never saves them. The lata that hilo talks to only writes down the candidates. If the command stops, nobody can connect. Phones that got a code and weren't connected are told, so that they stop showing it. If another phone was connected, they are told that too, and so is the phone that was connected before. The new one may not be the one that the user meant, so the app warns and says how to undo it.
- **The QR code is worth nothing afterwards.** Once connected, the phone gets a new secret, which its key for disconnecting is made from. The app takes only the test notification as proof that it is connected, not a reply through hilo, because whoever saw the QR code could make that up.
- A Home Screen app doesn't share storage with the browser, so the user copies the link from the browser into the app.
- **There is one phone at a time.** A new one takes over only once it is connected. Connecting the same phone again keeps its push address, so that it goes on getting notifications if the user stops halfway. The exception is when an address for the same push key was gone, because a phone may go on sending that for as long as the key is the same. The next QR code then has a new key, which the phone can take only by giving up its address. Someone who saw a QR code can cause that with a dead address. lata can't tell that from a reinstalled app, so the command warns the user to finish.
- **The phone disconnects by telling lata,** which removes it and signs the result. The app then turns off notifications and forgets the account. It also does so if hilo says that lata doesn't know the phone, because that is the answer if an earlier reply was lost or the user removed the phone on the Mac. hilo could make that up, so the app then tells the user to check on the Mac. The proof doesn't expire, so hilo could also hold it back and pass it on later. That can only disconnect a phone whose user asked for it, and never one that was connected again since. Apple's push service goes on accepting notifications for an app that has turned them off, so lata wouldn't find out by itself, and would report requests as sent that never arrive. It takes no passkey, only a key that can do nothing else, because it takes power away. The key comes in the test notification. If the Mac can't be reached, the phone stays connected, unless the user chooses to disconnect only there, such as when that Mac is gone for good. The app then tells them to check on the Mac. A lost phone has to be removed on the Mac.
- **The app shows whose account it is,** from the card in Contacts that is marked as the user's. That is only a label, and nothing is approved because of it. It is in the test notification, so hilo can't read it.
- **There is no fallback.** The push service accepting a notification doesn't prove that the phone showed it, so a fallback would miss the failures that matter most. If a notification certainly fails, lata tells the agent, which can have it try again, and the user can approve on the Mac. If that's unclear, lata doesn't repeat it.
- The app keeps the latest batch's link, so it shows what is waiting however it is opened. iOS doesn't always open the address that a notification gives. Each notification says when it was sent, so an older one that arrives late can't take the place of a newer one.
- A newer batch doesn't replace the page while the user's answer is on its way. They see the result first.
- Apple's push service is the only thing that lata connects to.
- **Agents never see a link for approving or for connecting a phone.** The reading tools leave out any message that has one, in whatever chat, because the user may text themselves the link for connecting.
- **What a stranger can do:** send so many answers that lata refuses more for a minute. Answers have a limit of their own, so looking up batches doesn't use it up. The same goes for questions about how sending goes, which the app may then not show. The user can always approve on the Mac.
- **Remaining risk:** trust in the page's host. The same page shows the batch and asks for the signature. Whoever controls it couldn't approve without the user, but could mislead them about what they approve. They would also need to get a bad batch into the outbox.

Test on an iPhone: notifications arrived within half a second, and a Home Screen app could create and use a passkey, and paste what was copied in Safari.

#### Allow a sender from a phone

The app can also ask whether to allow a sender. It works like a batch: encrypted content with its own key and ID, a notification, and the same proofs and passkey. It has its own format, so an app that is too old says that it can't open it.

- **lata writes everything on the screen:** the number, email or short code, how many texts they sent, and when the last one was. An agent only picks the sender, so it can't add wording of its own.
- **No text is shown, or read for this.** lata counts messages without loading what they say. If the user wants to see a text first, it is in Messages.
- **A remote agent can ask only about someone whose texts it would see,** if they were allowed: in a chat that is shared, and recent enough. Everyone else gets the same refusal, so an agent can't find out who is in Contacts. It can ask even if sending is off.
- **A remote agent doesn't learn what the Mac asked.** If a request from the Mac is in the way, or the user declined one about the same sender, it gets one neutral refusal that doesn't say which.
- **lata adds the sender that it saved,** never one from the answer.
- **A send that needs approval takes its place.** Otherwise a request that the user ignores could hold up their texts for a day. Nothing is lost, because the agent can ask again. A sender never takes the place of a send, or of another sender.
- **After the user declines on the phone, agents can't ask about that sender for a day.** An agent learns the answer by calling again, and that must not ask again. The user can still allow the sender on the Mac.
- **A notification that may not have arrived can be sent once more,** when the agent asks again. Until then, it isn't in the way of another sender.
- A request that nobody answers ends after a day. It stops being in the way sooner if the user adds the sender to Contacts, or allows them on the Mac, or cancels the request there. Cancelling isn't declining: an agent can ask again.

#### Allow a recipient while approving

When the user approves one text to one recipient in the app, a checkbox lets them stop being asked about that recipient. It is off until they tap it, and says that any agent can then text them.

- **Agents can't ask for it,** because it lets every agent text that person about anything, up to the hourly limit. They aren't told that it was offered or chosen.
- **The signature covers the choice.** With the box checked, the passkey signs a hash made from the batch's ID, instead of the ID. So hilo can't add the choice, or leave it out.
- **lata signs whether it allowed the recipient,** as part of its proof that the text was approved. The user can change the checkbox and try again if no reply came, and hilo could still deliver the first answer. The app shows what lata signed, not what was tapped last. If it can't know, it says that the recipient may be allowed.
- **lata adds the recipient that it saved,** never one from the answer, together with the approval. If it can't save it, nothing is approved, and the app suggests approving without the checkbox. It refuses that signature for a text where it didn't offer the choice.
- **It isn't offered for a text that waits for the hourly limit.** Its recipient is allowed already, or it is a reply, which would wait again anyway. That screen also says how many more texts approving allows, and the two are easy to confuse.
- **A group is allowed by its chat ID.** Allowing each member instead would let agents text them one by one, which isn't what the user agreed to. The group stays allowed when its members change, and the app says so. A text already waiting when someone joins still isn't sent.
- **Groups and people who aren't in Contacts need a setting,** because allowing one by mistake is worse: a group can have people the user doesn't know, and a text could have tricked an agent into writing to a stranger.
- It needs no new format. An older app ignores the offer, and shows no checkbox.

### Language

People have to understand what they approve, so lata shows it in their language: the questions in an MCP client, the preview of what would be sent, tool titles, and what the terminal shows when approving. Everything else in the terminal, and everything for agents, is in English. Agents can explain it.

- **The language is the Mac's,** or the one in `LATA_LANGUAGE`. MCP has no way for a client to say which one it wants. lata reads the Mac's settings, because `LANG` isn't set when it runs in the background. If it has no translation for any of the user's languages, it uses English. It never shows Simplified Chinese to someone who reads Traditional.
- **It isn't used to read phone numbers.** Someone in the US may read Spanish as it is written in Mexico, and the wrong country code could send a text to the wrong person.
- **The app on the phone gets the language, not the texts.** Most of what the app says doesn't depend on anything from lata, such as that the Mac is offline or that a request was changed. If a request could bring its own wording, anyone could make a link that asks something else on that page. The language is in the encrypted request and in the notification, so hilo can't read or change it.
- **A fluent speaker checks each language before lata uses it.** `npm run translations -- es` lists the texts, with where each one appears. The [glossary](https://github.com/hilosylatas/.github/blob/main/docs/glossary.md) keeps the words the same across lata, hilo and the app.
- Whole sentences are translated, with names and numbers put in by i18next, which also chooses the plural. A name can't bring in other text that way.

### Outbox

Texts wait in a small SQLite file that only the user can read, because several lata processes can run at once. Each text is deleted once it has a result.

- **What allowed a text is checked again just before each attempt,** because hours can pass. A reply isn't sent if the user or an agent has written there since, or since the user approved it. A text to a group isn't sent if someone joined, and nothing is sent once it has expired. An answer that hasn't reached the Mac yet can still be missed. An answer counts by its date, or if it reached the Mac after the text it answers, because the clock of either side can be wrong. It also counts in a chat for another number or email of the same person. Contacts that share a number, email or name count as one person, which can only make lata refuse more replies.
- **Only one lata sends at a time,** because macOS can let one control Messages and not another, depending on what launched it. The others only add to the outbox. hilo's lata always runs, so if sending is on there, it takes the job. If it stops, or hilo isn't used, a client's lata takes over, after about 15 seconds. That can also happen briefly after the Mac wakes. If one isn't allowed to control Messages, or can't read chat.db, it pauses the request, and the next one to take over tries once itself.
- Texts go out one at a time, 10 to 20 seconds apart. A single text goes ahead of a batch. The same text to the same person waits until the first has a result, or one message could count for both.
- A batch pauses after three texts in a row fail or are unclear, or at once if macOS doesn't let lata control Messages. Approving something the user had paused also resumes it.
- lata notes its place in chat.db before asking Messages to send. If it stops midway, the next lata looks for the message, and never sends it again, not even as SMS/RCS if it failed as an iMessage. When hilo stops, its lata first takes up to 5 seconds to finish the current text. A text that never got that far goes back in the queue.
- Whatever hasn't been sent a day after it was added or approved expires.
- Each request has an ID that the client chooses. Repeating a call returns the first result. lata compares exactly what the agent sent, before it looks at chats or rules, so a repeat works even if those have changed or can't be read. IDs are remembered for 30 days.

## Operational constraints

- **Folder access applies to the app that launches lata.** lata needs [two protected folders](setup.md#folder-access), not the whole disk. When a terminal or MCP client starts it, that is the app that needs access. For the daemon it is Node itself, granted to a specific binary path. If the daemon runs under a Node whose path changes on upgrade, the access silently stops applying and chat.db becomes unreadable. Run the daemon from a stable path (Homebrew's `node@26` at `/opt/homebrew/opt/node@26/bin/node`) and upgrade deliberately. Future enhancement: a small signed app bundle.
- **The Mac must stay logged in, awake, and signed in to Messages.** Folder access and Messages automation only work inside a user session, so this is a LaunchAgent, not a system daemon. For a laptop: on power, sleep disabled on power adapter, battery charge limit on.
- **chat.db is written constantly by Messages.** Use short read transactions; tolerate `SQLITE_BUSY` with a brief retry.

## Security

- Every incoming text is attacker-controlled input to an agent. Withholding unknown senders limits who can reach it, and [approval](#approval) limits who an agent can text.
- The relay has no key to read message content, because TLS ends on the Mac. The precise promise is "hilo doesn't have the keys to read your messages", not "hilo could never read them": whoever controls the hostname's DNS could obtain another certificate and intercept traffic. That is an active attack, visible in public certificate logs, and using your own domain keeps that control with you.
- The relay can't check access tokens, because they are encrypted too, so strangers' connections reach the front end. That is why it is a separate, sandboxed process.
- **lata has no socket.** Any program running as the same user could connect to one and borrow lata's folder access, and file permissions wouldn't help. The pipe between lata and the front end has no name or address that another program could open. Such a program could also open a debugger in lata by sending it a signal, unless Node runs with `--disable-sigusr1`. hilo's launcher sets that, and so do the commands in lata's docs. lata can't enforce it when something else starts it.
- **Other programs on the Mac are still a risk.** Folder access is granted to Node, so a program running as the user can have launchd run its own script with that Node. It could also change lata's code or Homebrew's files. Only a signed app that contains lata would fix this ([hilo #14](https://github.com/hilosylatas/hilo/issues/14)).
- The front end shares the launcher's Node, so its sandbox is what keeps it away from Messages. A second copy of Node wouldn't add much, because we expect macOS to apply the launching job's access to the programs it starts.
- lata doesn't fully trust the front end, because someone who breaks into it could make calls that look authorized. For remote requests, lata itself must enforce: only the read tools, `allow_sender`, which the user has to confirm on their phone, and, if they turned it on, [sending](#remote-agents) with its approval rules; [whether remote access is on](#pausing-remote-access), chat lists, unknown senders withheld, a limit on how far back they can read, a rate limit, and an access log without message content. `src/remote.ts` does this. The front end can also ask for an encrypted batch or sender by its ID, for [approval from a phone](#approval-from-a-phone), which it can't read or change. Those lookups only read the outbox. It can also pass on the user's answer from a connected phone, which lata acts on only with the passkey's signature or, to cancel, a proof made with the batch's key. Lookups and answers each have their own limit, and add at most one line a minute to the log. A flood of them could stop the page from working for a while, but not reveal or approve anything. Cursors and chat IDs can be forged, so the history limit goes by each message's date, and a chat with nothing recent looks the same as one that doesn't exist.
- No message content in logs by default.

## Prior art

Read for inspiration; don't copy code without checking the license (and then attribute correctly).

- [daveremy/imessage-mcp](https://github.com/daveremy/imessage-mcp): typedstream parser for `attributedBody`.
- [tszaks/imessage-mcp](https://github.com/tszaks/imessage-mcp): post-send verification, SMS/RCS fallback, delivery-failure listing.
- [captainmark23/mac-apps-mcp PR #84](https://github.com/captainmark23/mac-apps-mcp/pull/84): attributedBody decoding in both TS and SQL, fixture-based tests, reporting what chat.db shows after a send.
- [carterlasalle/mac_messages_mcp](https://github.com/carterlasalle/mac_messages_mcp): the most established Python implementation.
- [shadow173/imessage-mcp](https://github.com/shadow173/imessage-mcp): relay-plus-OAuth architecture, idempotency keys, send allowlists.
