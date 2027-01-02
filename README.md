# WhatsChat

Chat with your SillyTavern characters over WhatsApp. When someone on your approved list messages your spare WhatsApp number, their messages go into the SillyTavern chat you've mapped to them, and the character's reply goes back over WhatsApp. An optional "realistic texting" mode makes replies read and arrive like texts from a real person: short messages, read receipts, "typing…", and natural pauses.

It's built for personal use on a spare number. It only ever messages people on your list who have messaged first. If you switch it on for someone, their character can also [text first](#texting-first) now and then. There is no way to message anyone else, and nothing for bulk messaging.

> WhatsChat uses [Baileys](https://github.com/WhiskeySockets/Baileys), an unofficial WhatsApp Web client. Using unofficial clients is against WhatsApp's terms and can get a number banned. Use a spare number you can afford to lose.

## What you need

- SillyTavern 1.19 or newer (tested on 1.19 and 1.20.2), with an AI connection that works for normal chatting.
- Git and Node.js 20 or newer. SillyTavern already needs both.
- A phone with WhatsApp on the spare number, to scan a QR code once.
- Either a SillyTavern tab left open in a browser, or **background replies** turned on (see below). Replies are written by SillyTavern's page, so one of the two has to be running.

## Install

WhatsChat has two halves that live in the same repository: a **server plugin**, which talks to WhatsApp, and a **UI extension**, which drives SillyTavern.

### 1. Server plugin

```sh
cd SillyTavern/plugins
git clone https://github.com/kbm8fb8gsf-sudo/WhatsChat whatschat
cd whatschat
npm ci
npm run build
```

Then edit SillyTavern's `config.yaml`:

```yaml
enableServerPlugins: true
# Recommended: SillyTavern's auto-update pulls new code but doesn't rebuild it.
enableServerPluginsAutoUpdate: false
```

### 2. UI extension

In SillyTavern, open **Extensions → Install extension** and paste `https://github.com/kbm8fb8gsf-sudo/WhatsChat`.

If the repository is private, the installer can't fetch it. Clone it yourself instead:

```sh
cd SillyTavern/data/default-user/extensions   # or your user's folder
git clone https://github.com/kbm8fb8gsf-sudo/WhatsChat WhatsChat
```

### 3. Restart SillyTavern

The console should show `[WhatsChat] Loaded.`

### Updating

WhatsChat doesn't update itself. Pull and rebuild both copies, then restart SillyTavern and refresh the page:

```sh
cd SillyTavern/plugins/whatschat && git pull && npm ci && npm run build
cd SillyTavern/data/default-user/extensions/WhatsChat && git pull   # or use the Extensions menu's update button
```

To check it worked, the version under Extensions → Manage extensions should match the one in `manifest.json` on GitHub. If only one of the two copies was updated, the panel says which one is behind and hides your settings until they match. Phones sometimes keep using old saved files after an update, so you may need to refresh twice.

If you use background replies, also run `npm run browser:install` again in `plugins/whatschat`. An update may need a newer browser, and the panel will tell you if it does.

## Setting up

1. Open **Extensions** (the cubes icon) and expand **WhatsChat**.
2. Tick **Connect to WhatsApp**. A QR code appears.
3. On the phone with the spare number, open **WhatsApp → Settings → Linked devices → Link a device** and scan the code. The status changes to **Connected as +…**.
4. Under **Contacts**, click **Add contact** and fill in:
   - **Phone number** with the country code, e.g. `+44 7700 900123`.
   - **Name**: optional, just for you.
   - **Character** to talk to.
   - **Chat** to use. "New chat on the first message" creates a fresh chat for this person, and WhatsChat remembers it.
   - **Style**: the texting style for this person, or the default.
5. Click **Save**.

That's it. When that person messages the spare number, SillyTavern switches to their chat, writes the reply, sends it, and switches back to whatever you were doing.

## Background replies: no tab needed

Normally a SillyTavern tab has to be open somewhere, because SillyTavern's page is what writes the replies. With **background replies** on, WhatsChat runs its own hidden copy of that page on the server in a headless browser, so replies keep working with every tab closed. Your prompts, presets, lorebooks and extensions are used exactly as in a normal tab.

### Setting it up on an Ubuntu server

Install a headless Chrome for WhatsChat. This is a one-time download of about 100 MB:

```sh
cd SillyTavern/plugins/whatschat
npm run browser:install                     # as the user that runs SillyTavern
sudo env "PATH=$PATH" npm run browser:deps  # once: installs the system libraries it needs (apt)
```

- Run `browser:install` **as the same user that runs SillyTavern**, because the browser is saved in that user's home folder (`~/.cache/ms-playwright`). If SillyTavern runs as a service under its own user, use e.g. `sudo -u sillytavern npm run browser:install`.
- The `env "PATH=$PATH"` part lets `sudo` find Node when it was installed with nvm.
- It works on Ubuntu 22.04 and 24.04, on both x86-64 and ARM64 servers.

Then in the WhatsChat panel, tick **Reply even when no SillyTavern tab is open** and click **Save**. Within a few seconds the status shows **Running: replies no longer need a tab open**.

**If SillyTavern asks for a login** (user accounts, or the username and password prompt it uses with `listen: true`), open **SillyTavern login and advanced options**, enter the username and password, and click **Save login**. The password is stored in `data/background-login.json`, readable only by your user, and is never shown again.

### Which AI it uses

The hidden copy is SillyTavern itself, logged in as the same SillyTavern user, so it uses exactly what that user has selected. That covers the API type (Chat Completion, Text Completion and so on), the provider and model, and the connection profile. Your API keys stay where SillyTavern keeps them, in its own `secrets.json` on the server, and the hidden page never sees them: it asks the SillyTavern server to make the request, just like your tab does. To change the AI, change it in your own tab. The hidden copy picks it up before its next reply.

The hidden copy connects to the AI by itself when it starts, even if **Auto-connect to Last Server** is off. That box stays as you set it. The panel shows whether it's connected.

### What changes when it's on

- **Your tabs stop switching chats.** The hidden copy does that work, so a tab you're using stays where you left it.
- **Open chats stay current.** If you have a contact's chat open in a tab, it refreshes itself when a WhatsApp message comes in.
- **Your changes are picked up.** When you change settings, a character or a lorebook in your tab, the hidden copy reloads before its next reply, which takes a few seconds. It also reloads after 5 quiet minutes, in case something changed elsewhere. It never saves SillyTavern's settings itself, so it can't undo yours.
- **Memory:** it uses about 0.5 GB of RAM. On a 1 GB server that may be too much.
- **If something goes wrong**, the panel says what in plain words, and any open tab handles replies in the meantime. **Try again** restarts it once you've fixed the problem.

## Texting first

A character can start a conversation by itself, the way a friend would. It's off until you tick **Can text first** on a contact and save.

At certain moments, WhatsChat privately asks the character whether it would really text this person right now. It's told the time where they are, how long it's been, and why it might want to. The character can say no, and then nothing is sent and nothing is added to the chat. If it says yes, its message goes into the chat and out over WhatsApp with the usual "typing…" and pauses.

There are three kinds of moment, and you can turn each one off:

- **Follow-ups.** Half an hour after a conversation goes quiet, the character looks it over and notes up to three things worth asking about later, and when ("their exam is on Thursday"). You can see these under the contact, and **Forget these** clears them.
- **Good morning and good night.** Considered on some days only, at a different time each day.
- **Check-ins**, 8 to 24 hours after the last message.

### Limits

- It never texts someone who hasn't messaged that character first.
- At most 2 a day per person, at least 3 hours apart.
- Never between 10pm and 8am **where they are**. Your own time zone is filled in from your browser. If someone lives elsewhere, set theirs on their contact.
- Never during a conversation, or within an hour of one.
- After 2 unanswered messages it stops until they write again.

You can change the daily number, the quiet hours and when it stops in the panel. **Try now** asks the character straight away, which is handy for testing. It skips the timing limits, but not the first or last rule above.

### Good to know

- It needs background replies running or a SillyTavern tab open.
- Every time the character is asked costs one AI request, even if it says no. That's a few a day per person at most, plus one after each conversation for follow-ups.
- How sensible it is depends on your AI. A small model may say yes too often, or miss things worth following up.
- Automated messages nobody asked for are the sort of thing WhatsApp looks for. Only switch this on for people who know about it and are happy to get them.

## Time and memory

SillyTavern saves when each message was sent, but never tells the AI. And once a chat is too long to send in full, the oldest messages drop off. So "im back home" at 5pm turns into "they're home", with no idea since when. WhatsChat fixes both for your contacts' chats, and leaves your other chats alone.

**The character knows when things were said.** Each text from the contact reaches the AI with its time, and with how long the gap was if it was half an hour or more. The character is also told the date and time now. This works for messages you already have.

**It keeps dated notes.** Every 20 new messages or so, the AI writes down what's worth remembering. WhatsChat then adds the time itself, from the message the note is about, so the AI can't get it wrong. The character sees the notes with every reply:

```
Yesterday, Fri 1 Jan 2027
- 21:15: Alice started a new job.
Today, Sat 2 Jan 2027
- 17:03: Alice got home from work.
```

When the notes get long, older ones are combined into shorter ones that keep their dates.

To read them, open **What the character remembers** on a contact. Tap a note to change it, or delete it. **Write notes now** reads everything that hasn't been noted yet, and **Start again** throws the notes away and rereads the whole chat.

### Good to know

- **Set your time zone** under **Time and memory**, especially if SillyTavern runs on a server, whose clock is often in another zone. A contact who lives elsewhere can have their own.
- **Dates in character cards and author's notes** (`{{time}}`, `{{date}}`) follow that time zone too when background replies are on. They don't follow a contact's own time zone. If the two differ, the character is told that the contact's time is the right one.
- **Nothing is added to your chats.** The times and notes only go into what the AI reads, so you won't see them in SillyTavern.
- **It costs about one extra AI request per 20 messages.** A long existing chat is caught up a part at a time, with one extra request after each reply, or all at once with **Write notes now**.
- **New texts wait while notes are being written**, as SillyTavern does one thing at a time here. With a model that thinks for a long time, that can be a few minutes.
- **Turn off SillyTavern's own Summarize** for these chats. Its summaries have no times, so the two can disagree.
- **Don't combine it with an extension that gives the story its own clock.** These chats run on real time.
- Notes don't change when you edit or delete old messages. Change the note, or use **Start again**.
- How good the notes are depends on your AI. The times don't.

You can turn off the times and the notes separately.

## How it behaves

- **Quick messages are grouped.** People often send a thought as several quick messages. WhatsChat waits until they stop for a few seconds (6 by default), then hands them to the character as one message.
- **It waits while they're typing.** Their messages aren't handed over until they've finished, and if they start typing before the character's texts have gone out, those wait too. It never waits more than 5 minutes. WhatsApp only reports typing to numbers that appear online, so yours shows as online for about 20 seconds after each message. You can turn this off.
- **They can interrupt.** If they send something while the character's texts are still going out, the rest are stopped. The character is told what it didn't get to say, and decides whether to finish the thought or drop it. If nothing had been sent yet, the whole reply is taken back and a new one covers everything. That only happens once in a row, so someone who keeps texting still gets answers.
- **One conversation at a time.** SillyTavern has a single open chat, so if several people write at once they're answered in turn.
- **Your chat comes back.** After replying, WhatsChat returns SillyTavern to the chat you were on. You can turn this off. If you're in the middle of generating something yourself, it waits for you to finish first.
- **Nothing is "seen" until SillyTavern picks it up** (except with the Auto style while the chat is open). If no SillyTavern tab is open, messages wait unread. When you open a tab they're answered, unless they're over 12 hours old.
- **Replies are tidied for texting.** WhatsChat removes things like `Seraphina:` prefixes, `*smiles*` actions, `<think>` reasoning, OOC notes and markdown before sending. Your SillyTavern chat keeps the original, except that the unsent part of an interrupted reply is removed, so the chat matches what they received.
- **Photos, voice notes and stickers** arrive as text such as `[sent a photo]` so the character knows. You can turn this off.
- **Contacts can't use `{{shortcodes}}`.** Text a contact types is passed on as-is, so they can't read your persona or system prompt or change your variables. You can turn this off.

### Texting styles

| Style | Seen after | "Typing…" | Long replies |
|---|---|---|---|
| **Off** | instantly | not shown | one message, sent straight away |
| **Auto** | while chatting: within 2 s. After half an hour or more: 25–95 s. In between: a mix | about 6 letters a second | split, 1–3 s pauses |
| **Quick** | 2–8 s | about 7 letters a second | split into a few messages, short pauses |
| **Natural** (default) | 5–40 s | about 4.5 letters a second | split, 1–3 s pauses |
| **Busy** | 1–8 minutes | about 3.5 letters a second | split, 2–6 s pauses |

The time the AI spends writing counts towards the "typing…", so a slow model doesn't add delay on top. Under **Fine-tune timing** you can override the read delay, typing speed and pauses. Each contact can have its own style.

**Auto** goes by when the character last read or sent something in that chat. For 3 minutes after that, it acts as if the chat is still open: messages are seen as they arrive and answered straight away. The longer the gap after that, the slower it is to notice, until after half an hour a reply takes roughly half a minute to two minutes. Texting again while you wait doesn't start the wait again. Leave "Seen after" blank under **Fine-tune timing**, or it replaces this. After SillyTavern restarts, the first message counts as following a long gap.

When the style isn't Off, the character also gets a short instruction while writing a WhatsApp reply: text like a real person, keep it short, no narration, and separate messages with a blank line. You can edit or disable it. It's only added to WhatsApp replies, never to your normal chats.

## Your data

Everything WhatsChat stores is in `plugins/whatschat/data/` (or the folder named by the `WHATSCHAT_DATA_DIR` environment variable). It's ignored by git.

- `config.json` holds your settings and contacts.
- `auth/` is the WhatsApp session, effectively the key to the account. It's only readable by your user. Don't share it.
- `proactive.json` holds what texting first needs: when each person last wrote, when their character last texted, and what it plans to ask about. It's only readable by your user.
- `notes/` holds what each character remembers, one file per chat. It's only readable by your user.
- `background-login.json` holds the SillyTavern login for background replies, if you saved one. It's only readable by your user.

**Log out of WhatsApp** in the panel unlinks this computer from the phone and deletes `auth/`.

## Troubleshooting

| What you see | What to do |
|---|---|
| "The WhatsChat server plugin isn't running" | Check `enableServerPlugins: true`, that you ran `npm ci && npm run build` in `plugins/whatschat`, and look for `[WhatsChat]` lines in SillyTavern's console. |
| "Reconnecting… Last error: …" | Usually a network problem. WhatsChat keeps retrying, waiting a little longer each time (up to 5 minutes). |
| "WhatsApp unlinked this device" | The phone removed the link. Tick **Connect** again and scan a new code. |
| "Another session … took over" | The same WhatsApp link is in use elsewhere (e.g. a second SillyTavern). Stop the other one, then tick **Connect** again. |
| A contact's messages are ignored | Check the number has the right country code. SillyTavern's console logs `Ignored a message from …: not on the allowlist`. If that shows `lid:12345…` instead of a phone number, WhatsApp hid the number: add a contact with exactly that `lid:…` text as the number. |
| "Couldn't reply to …" pop-up | SillyTavern couldn't generate. Usually the AI connection is down, or the mapped chat or character was deleted. The message is skipped. |
| "The reply … wasn't sent (it was empty …)" | After removing narration and formatting, nothing was left. Try the instruction note, or a different style. |
| A character never texts first | Look at the line under the contact. It must have been messaged first, and it may simply have chosen not to. Click **Try now** to test. "It couldn't be asked" means SillyTavern isn't connected to the AI. |
| The character has the time wrong | Check **Your time zone** under **Time and memory**, and the contact's own time zone if it has one. Then click **Save**. |
| No notes appear | They start once about 26 messages have built up. Click **Write notes now** to see what goes wrong, if anything. After a failure, WhatsChat waits for 10 more messages and then reads fewer at once. |
| Notes: "The AI ran out of room while thinking" | The AI's thinking counts towards its response length, and it used all of it before writing anything. Notes get your own response length, or 8192 tokens if yours is shorter, as far as the context size allows. In SillyTavern's AI settings, lower **Reasoning Effort**, or raise the response length above the number in the message. If it's already higher, raise the context size. Then click **Write notes now**. |
| Notes: "The AI's answer wasn't in the form asked for" | The AI answered but didn't follow the instructions. Click **Write notes now** to try again. If it keeps happening, use a different model. |
| Background: "Chromium is not installed" | In `plugins/whatschat`, run `npm run browser:install` as the user that runs SillyTavern, then click **Try again**. |
| Background: "Chromium is missing system libraries" | Run `sudo env "PATH=$PATH" npm run browser:deps` once in `plugins/whatschat`, then **Try again**. |
| Background: "SillyTavern asks for a username and password" / "didn't accept the login" | Enter or fix the login under **SillyTavern login and advanced options**. WhatsChat doesn't keep retrying a wrong password, so SillyTavern won't lock this machine out. |
| Background: "the WhatsChat extension didn't start" | The extension must be installed for the SillyTavern user the hidden copy logs in as. If you installed it for one user only, either install it for that user too, or use "Install for all users". |
| Background: "Running, but not connected to the AI" | SillyTavern couldn't reach the AI: check the API settings and key in your own tab, and that a local model server is running. The hidden copy retries the connection before its next reply. |
| Background: "Could not open SillyTavern at …" | SillyTavern's address couldn't be worked out, e.g. behind a reverse proxy. Enter it (as seen from the server, e.g. `http://127.0.0.1:8000/`) under advanced options. |

To see more detail in the console, start SillyTavern with `WHATSCHAT_DEBUG=1`.

## Development

```sh
npm ci
npm run check   # lint, type checks (server and extension), tests
npm run build   # compiles the server plugin to dist/
```

- `server/src`: the plugin, in TypeScript (strict). `transport/` is the only code that knows about WhatsApp; `core/` holds the pure logic (allowlist, grouping, cleaning, splitting, pacing, queues).
- `extension/`: the UI extension, in plain ES modules type-checked with JSDoc. `st-bridge.js` is the only file that touches SillyTavern internals.
- [`PLAN.md`](PLAN.md) has the architecture and decisions, and [`docs/manual-test.md`](docs/manual-test.md) is the hands-on checklist for a real phone.
