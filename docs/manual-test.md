# Manual test checklist

The automated tests cover the logic, the HTTP API and the SillyTavern side, including full runs inside real SillyTavern 1.19 and 1.20.2 with a stand-in for WhatsApp. They can't pair a real phone. This checklist covers what only a real phone can show. Use the spare number for WhatsChat, and a second phone (or a friend) as the "contact".

Before starting: SillyTavern is running with a working AI connection, WhatsChat is installed (see the README), and a SillyTavern tab is open.

## Pairing

- [ ] Tick **Connect to WhatsApp**. Within a few seconds the status says "Scan the QR code…" and a QR code appears.
- [ ] Wait about a minute without scanning. The code refreshes by itself.
- [ ] Scan it from the spare phone (**Linked devices → Link a device**). The QR disappears and the status shows "Connected as +<spare number>".
- [ ] The spare phone's Linked devices list shows the new device.
- [ ] Restart SillyTavern. It reconnects on its own, with no new QR code.

## Allowlist

- [ ] Add the contact's number with the **Off** style and **New chat on the first message**, then Save.
- [ ] From a number *not* on the list, send a message. Nothing happens: no reply, no blue ticks. The console logs "Ignored a message from +…: not on the allowlist".

## First conversation (Off style)

- [ ] From the contact, send "hi". Within a few seconds SillyTavern switches to the character, a new chat appears containing "hi" and the reply, then SillyTavern switches back to the chat you had open.
- [ ] The contact gets the reply as one message, without `Name:` prefixes or `*actions*`.
- [ ] In the panel, the contact's Chat now shows the new chat's name. (Re-open the panel if it was open.)
- [ ] Send two messages quickly ("are you there?", "hello?"). They arrive in SillyTavern as one user message with two lines, and get one reply.

## Realistic texting (Natural style)

- [ ] Change the contact's style to **Natural** and Save.
- [ ] Send a question that invites a longer answer. The blue ticks appear after a delay (5–40 s), then "typing…" shows. The reply arrives as two or three separate messages, with "typing…" before each.
- [ ] The phone shows "typing…" for the whole time it should (it's refreshed every 8 seconds), and it stops once the last message arrives.
- [ ] A little while after the reply, the spare number stops showing as "online".
- [ ] In SillyTavern, open the prompt inspector for that reply (or the console). The texting instruction was included. Then generate a normal reply in some other chat: the instruction is **not** there.

## Auto style

- [ ] Choose **Auto** and Save. After at least half an hour without messages, send one. The blue ticks take about 25–95 s, and the reply follows soon after.
- [ ] Answer straight away. The blue ticks appear within a couple of seconds, and the reply comes much sooner.

## Waiting while they're typing

- [ ] From the contact's phone, send a message, then straight away start typing another and keep going for 20 seconds or so. The first message isn't read or answered until you send the second. Both are answered together.
- [ ] Send a message, and when "typing…" appears, start typing yourself. The character's "typing…" goes away and nothing arrives. Delete what you typed: a few seconds later its reply comes.
- [ ] If it doesn't wait, check whether the character's number shows as online just after you send a message. If it doesn't, start SillyTavern with `WHATSCHAT_DEBUG=1` and look for "Could not watch for typing".

## Interrupting

- [ ] Get a reply of several texts (ask for a story). After the first one or two arrive, send something. The rest don't arrive, and the next reply reacts to what you said.
- [ ] In SillyTavern, the character's cut-off message shows only the texts you received.
- [ ] While "typing…" shows, before any text arrives, send another message. You get one reply covering both.

## Edge cases

- [ ] Close every SillyTavern tab and send a message. No blue ticks appear. Open SillyTavern: the message is then read and answered.
- [ ] Send a photo with a caption. The character receives `[sent a photo]` plus the caption.
- [ ] Send `{{user}}`. In SillyTavern the message shows `{{user}}` literally, not your name.
- [ ] Start generating something in another chat, and while it's writing, send a WhatsApp message. WhatsChat waits for your generation to finish, then handles the message.
- [ ] Disconnect the AI (e.g. stop the API), then send a message. A "Couldn't reply to …" pop-up appears and "typing…" doesn't stay on. With the Natural or Busy style, the message also stays unread if the failure came before its read delay was up.
- [ ] Turn off Wi-Fi on the computer for about a minute. The status shows "Reconnecting…"; when the network returns it says "Connected" again by itself.

## Logging out

- [ ] Click **Log out of WhatsApp** and confirm. The device disappears from the spare phone's Linked devices, the status says logged out, and `plugins/whatschat/data/auth/` is gone.
- [ ] Ticking **Connect** again shows a new QR code.

## Background replies (on the Ubuntu server)

- [ ] In `plugins/whatschat`, run `npm run browser:install` as the SillyTavern user, and `sudo env "PATH=$PATH" npm run browser:deps` once.
- [ ] Tick **Reply even when no SillyTavern tab is open** and Save. Within about 30 seconds it shows "Running".
- [ ] Close every SillyTavern tab. Send a WhatsApp message: it's read and answered as usual.
- [ ] Open SillyTavern on a different chat and send a WhatsApp message. Your tab doesn't move.
- [ ] Open the contact's chat in your tab and send a WhatsApp message. The new messages appear in your tab without you reloading.
- [ ] Change a setting (e.g. the response length) in your tab, then send a message. The console logs "Reloading to pick up changes before replying", and the reply uses the new setting.
- [ ] If SillyTavern has a login: before saving it, the panel says SillyTavern asks for one; after **Save login**, it runs.
- [ ] Stop SillyTavern. `ps aux | grep headless_shell` shows nothing left behind.

## Texting first

- [ ] Tick **Can text first** on a contact who hasn't messaged yet, and Save. The line under them says it's waiting for them to message first, and **Try now** is refused.
- [ ] Send a message from that phone mentioning something coming up ("exam on Thursday"). It's answered as usual.
- [ ] Click **Try now**. Either a message arrives, with "typing…" first, or the panel says the character chose not to text. If a message arrives, it's in the SillyTavern chat, and the question the character was asked is not.
- [ ] Leave the chat alone for about 35 minutes. The panel shows what the character plans to ask about, with a sensible date.
- [ ] Don't answer two messages in a row. The panel says **Paused**, and **Try now** is refused. Write back: it's no longer paused.
- [ ] Leave it on for a few days. Nothing arrives during quiet hours (check with a contact in another time zone if you have one), and never more than the daily limit.

## Time and memory

- [ ] Under **Time and memory**, check **Your time zone** and Save.
- [ ] Text "im back home". Half an hour or more later, ask "how long have i been home?". The answer is about right.
- [ ] Ask "what time is it?". It matches your phone. If a card or author's note uses `{{time}}`, it agrees.
- [ ] The contact's chat in SillyTavern shows no times or notes inside the messages, and neither do the texts you receive.
- [ ] Open **What the character remembers** on a contact and click **Write notes now**. Notes appear, and their times match the messages they're about.
- [ ] Change one note and delete another. Close and reopen the list: both changes are still there.
- [ ] Keep chatting for 30 messages or so. New notes appear by themselves.
- [ ] With a reasoning model, do the same with SillyTavern's response length set low (e.g. 300). Notes are still written.
- [ ] Your own chats with other characters aren't affected.

## Shutdown

- [ ] Send a message with the **Busy** style and stop SillyTavern (Ctrl-C) while the reply is waiting to be sent. SillyTavern exits within a few seconds, and the queued messages are sent before it exits.
