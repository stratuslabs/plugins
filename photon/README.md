# @stratusagent/plugin-photon

Text a Stratus agent from your phone over iMessage, on a line
[Photon](https://photon.codes) hosts. You don't need a Mac, an Apple ID for
the agent, or a public URL. The daemon connects out to Photon, and texts
arrive over that connection.

The plugin is built on Photon 2.0. It talks to Photon through Photon's API
client (`@photon-ai/api`) and reads the project's events over Photon's
event stream. It replaces `@stratusagent/plugin-imessage-photon`, whose
last version, 0.2, reads Photon 1.0 (Spectrum) projects: see
[Moving from plugin-imessage-photon](#moving-from-plugin-imessage-photon).

> Every message passes through Photon's servers. Read Photon's terms and
> privacy policy before you put anything sensitive on this channel.

## What it does

- **One-to-one chats.** The agent answers each person in the chat they
  texted from, with one ongoing session per person. It refuses group chats
  for now.
- **Only the people you list.** By default the agent answers only its
  `principals`. Photon must also say iMessage carried the text, because an
  SMS sender id can be forged. Set `admit: "anyone"` to answer strangers
  too; their turns are labeled `unknown`.
- **Approvals by text.** A gated tool call goes to the agent's approvers as
  a text with a six-character code. An approver answers `Y K7QM2X`,
  `N K7QM2X` or `ALWAYS K7QM2X`. A code only counts when an approver sends
  it over iMessage. Three wrong answers deny every request that's waiting,
  and the approvers are told someone may be guessing.
- **Replies read like texting.** An answer goes out as one text per
  paragraph, at most six (the rest stays in the sixth). A list, a code
  block or a table stays in one text, together with a heading or a line
  ending in a colon that introduces it. Anything over 4,000 characters is
  still cut into more texts. What the agent writes before it calls a tool
  goes out when the tool starts, and the typing indicator comes back while
  it keeps working. Approval texts, notes and `message.send` stay one text
  each. Every text counts against Photon's daily send quota.
- **Read when picked up.** When the agent takes a text (a message, an
  approval answer or `stop`), the plugin marks the conversation read as the
  agent, so the sender sees "Read" while the agent works. This marks the
  whole conversation read. A text the plugin refuses stays unread.
- **`stop`.** When an approver texts `stop` during a turn in their chat,
  the turn ends, a write-up the runtime started there included, and they
  get one "Stopped."
- **Nothing lost across a restart.** Photon numbers the project's events
  and keeps them for a while. The plugin stores how far it has read. At the
  next start Photon sends everything after that, so texts sent while the
  daemon was down are answered, and none is answered twice. Every text goes
  out with an idempotency key its retries reuse, and each text of a reply
  keeps its key across a restart, so when Photon gets a text twice it keeps
  one copy. A
  reply cut off by a restart is finished at the next start from the
  session: the texts that went out aren't repeated, and the rest are sent. Catch-up
  skips texts older than `replayCapHours` (default 24) and logs them.
- **Work that finishes later.** A turn the runtime starts in someone's
  chat, with no text behind it, is texted to them too: the write-up of a
  background task's result, which an agent with a `front:` uses to answer
  right away and report back when the work is done. Its words before a
  tool go out as it says them, then the files its tools made, then its
  answer. If such a turn fails, what it said as it went is followed by its
  files and one short note saying why, and the text whose turn a restart
  cut off is told that once. When the write-up of a task's result fails
  or says nothing, the runtime texts the task's own result notice to the
  person, as long as they're one of the agent's principals or approvers.
  A task's own steps stay in its session and are never texted. It needs a
  daemon that says which turn is running on a session (`activeTurnId`);
  without one, only turns a text started are texted.
- **`message.send` and schedules.** The agent can text its principals and
  approvers first, and nobody else. It texts from its project's line, in
  the conversation the person last texted it in, which is remembered across
  restarts, or else in a new one Photon opens with them.
- **People by name.** Give someone a name in the config (see
  [Configuration](#configuration)) and the agent texts them by that name,
  in `message.send`, a schedule's destination or `imessage.send_file`, in
  any case. Their texts say the conversation is with that name, and the
  agent's prompt lists the named people it can text, by name only. Their
  number never has to reach the agent's prompt, memory or another
  channel. The list needs core 0.15.4 or later; an older core leaves it
  out, and names still work.
- **Photos and files you send.** Each is downloaded from Photon once the
  text is admitted. A JPEG, PNG, GIF or WebP photo reaches the turn as an
  image, and so does a sticker sent on its own, which the agent is told is
  a sticker. An iPhone photo in HEIC is made a JPEG first, at most 2048
  pixels a side: with `sips` on macOS, and on Linux with libheif's and
  libjpeg-turbo's tools (see
  [HEIC photos on Linux](#heic-photos-on-linux)). On a host without them
  it can't be converted, so the agent gets its name and says it can't see
  it. Under
  `admit: "anyone"`, a stranger's HEIC photo isn't decoded on the host at
  all; only principals' photos are. A small UTF-8 text
  file (Markdown, CSV, JSON and the like, up to 100 KB each and 200 KB a
  text) is read into the message. Anything else, or anything over the
  caps (core's for images, 25 MB for a HEIC photo before it's converted)
  or not downloaded within a minute, reaches the agent by name with the
  reason. Voice messages aren't read. While a text's
  files download, later texts in that chat wait, so turns start in the
  order the texts were sent. A file still downloading when the daemon
  stops is read again at the next start.
- **Your files, kept.** A photo or text file a principal sends is also
  saved in the agent's workspace, under `attachments/photon/`, and the
  turn is told the path. The agent can then send it on with
  `imessage.send_file`, use it in a file it makes, or edit it. A saved
  file keeps the sender's name and extension, letters and digits in any
  script, after a time stamp; other characters become `_`. A converted
  HEIC photo is saved as its JPEG. Stickers and strangers' files aren't
  saved. The directory keeps at most 1,000 files and 256 MB. When it's
  full, a new file still reaches the turn, but it isn't saved and the agent
  is told why. Nothing is deleted to make room. Saving needs a host that
  gives plugins agent workspaces, as the daemon does.
- **Files it makes.** When a tool in the turn returns a file (an ok result
  with `file` or `files`, as `filePathsOf` in `@stratusagent/core` reads
  it), the file is texted in the chat when the turn ends: after anything
  the agent said before the tool call, before the rest of its answer. It
  goes out under an id that is the same after a restart, so the person
  gets one copy. A file that is a link, has a second name, is over 100 MB, or was changed
  after the tool result named it isn't sent. When a file doesn't go out,
  the person is told which one and why, and the log says so too.
- **`imessage.send_file`.** A tool that texts a file from the agent's
  workspace to one of its principals, from any conversation, so a turn on
  a phone call can send an image. See [Sending a file](#sending-a-file).
- **Tapbacks, both ways.** A tapback or sticker the person puts on one of
  the agent's texts reaches the agent as a short note that says which text
  and what was put on it, with a sticker shown as an image. The agent may
  leave it unanswered. A tapback answers no approval request, whatever
  text it is on. The agent can put a tapback of its own on the person's
  texts with `imessage.tapback`. See
  [Tapbacks and stickers](#tapbacks-and-stickers).
- **Inline replies, both ways.** When the person uses Reply on an earlier
  text, the agent sees which text it was. When the agent answers a text
  the person has already texted again behind, the answer is attached to
  that text. See [Inline replies](#inline-replies).
- **Plain text.** Photon 2.0 sends iMessage text without formatting,
  effects or link previews, so the agent's markdown is taken out and its
  words go as they read. See [Formatting](#formatting).
- **Edits and unsends.** When the person edits a text before the agent has
  started on it, the agent gets the new words, and a text unsent by then
  isn't answered. Once the agent has started on it, an edit or unsend comes
  to the agent as a note (`[They edited their text "...". It now reads:]`
  and the new words, or `[They unsent their text: "..."]`), which it may
  leave unanswered. A text is usually started on as soon as it arrives, so
  most edits reach the agent as a note. Neither is ever read as `stop` or
  an approval answer, and the same rules hold for edits caught up after a
  restart.

## Set it up

1. Create a Photon 2.0 project at [app.photon.codes](https://app.photon.codes)
   and give it an iMessage line. Its id starts with `pho_prj_`. Create an
   API key for it (it starts with `pho_sk_`). On a shared line, a key that
   can read the project's platforms (`platforms:read`) also lets the agent
   know which number each person texts it on (see [Your number in each
   chat](#your-number-in-each-chat)).
2. Install and enable the plugin in `~/.stratus/config.json`:

   ```jsonc
   {
     "plugins": {
       "@stratusagent/plugin-photon": {
         "enabled": true,
         "approvers": [{ "name": "Dylan", "handle": "+15551234567" }],
         "principals": ["+15551234567", "you@icloud.com"]
       }
     }
   }
   ```

3. Store the project id and API key for the agent that answers on the
   line. The command asks for each value and doesn't echo it:

   ```sh
   stratus channel set photon --agent ava projectId apiKey
   ```

4. Restart the daemon (`stratus restart`), then text the line from a phone
   whose number or Apple ID is in `principals`.

Each agent has its own Photon project. The texts sent to it before the
agent's first start are history and get no answer.

### HEIC photos on Linux

An iPhone sends camera photos as HEIC, which the model can't read. On
Linux the plugin converts them with four tools it looks for on the
daemon's `PATH` when it loads: `heif-convert` and `heif-info` from
libheif, and `djpeg` and `cjpeg` from libjpeg-turbo. On Debian or Ubuntu:

```sh
sudo apt-get install libheif-examples libjpeg-turbo-progs
```

Ubuntu 24.04 also needs `libheif-plugin-libde265`, the HEIC decoder,
which it doesn't install with the rest. Restart the daemon afterwards. A
screenshot is a PNG and needs none of this.

## Moving from plugin-imessage-photon

`@stratusagent/plugin-imessage-photon` 0.2 read Photon 1.0 (Spectrum)
projects, whose ids are UUIDs, with a project secret. This plugin reads only
Photon 2.0 projects, under a new package and channel name. To move an agent:

1. Create a Photon 2.0 project with an iMessage line and an API key, as in
   [Set it up](#set-it-up). Its line has its own number, so the people the
   agent texts with text that number from now on.
2. In `~/.stratus/config.json`, rename the plugin block from
   `@stratusagent/plugin-imessage-photon` to `@stratusagent/plugin-photon`.
   Its settings are the same, except that `linkPreviews` no longer does
   anything.
3. Store the new id and key with `stratus channel set photon
   --agent <id> projectId apiKey`, then restart the daemon.

The old plugin's state and stored secrets are left as they were, so going
back to it picks up where it stopped. Conversations start fresh, because
the sessions are named after the channel.

## Configuration

Settings at the top are every agent's defaults. An entry under
`agents.<id>` replaces a setting for one agent. Lists replace each other;
they aren't merged.

| Setting | Default | What it does |
| --- | --- | --- |
| `approvers` | required | Phone numbers (E.164, like `+15551234567`) or Apple ID emails that may answer approvals by text and send `stop`. An approver who isn't a principal gets approvals in the chat they last texted the line from, though the agent doesn't answer their texts. |
| `principals` | the approvers | Who the agent answers, and trusts as a user, when iMessage carries the text. |

Either list takes a person as a handle or as `{ "name": "Dylan", "handle":
"+15551234567" }`. A name is up to 40 letters, digits, spaces, dots,
apostrophes or hyphens, with a letter in it, and is one person's: the load
fails if two people share a name or one person has two. A name given in
one list counts in the other, so a person needs it only once.
| `admit` | `"principals"` | `"anyone"` also answers strangers, as `unknown`. |
| `replayCapHours` | `24` | Catch-up after an outage skips texts older than this. |
| `linkPreviews` | `true` | Accepted, and does nothing for now: Photon 2.0 sends no link previews. |

## Sending a file

`imessage.send_file` takes `path` (absolute, or relative to the agent's
workspace) and `to` (a principal's name, phone number or Apple ID email). Leave
`to` out to send to the person the iMessage conversation is with, or to the
agent's only principal. An agent with a `tools` list needs
`imessage.send_file` on it.

- It sends only to the agent's `principals`. Approvers who aren't
  principals are refused too.
- It sends only a file inside the agent's workspace, checked through
  links: a link inside the workspace to a file outside it is refused.
- It is `safe`, because it reaches only the people the agent already
  answers, with what it could already put in a reply to them, and a
  `gated` tool can't run on a phone call, where nothing can be approved.
  To be asked first anyway, raise it in the plugin block:
  `"toolRisks": { "imessage.send_file": "gated" }`.
- A call that runs again, as a recovery after a restart does, sends under
  the same id, so the person gets one copy.
- When Photon refuses the file, the tool fails and says so, so the agent
  knows it didn't go out.

## Tapbacks and stickers

When the person puts a tapback (love, like, dislike, laugh, emphasize,
question or an emoji) or a sticker on one of the agent's texts, the agent
gets a turn with a note such as `[They reacted ❤️ (love) to your text:
"See you at 5."]`. The quote is cut to 160 characters. A sticker comes
with its image. The turn may end without a reply, and the plugin shows no
typing indicator for it. Nothing happens for a tapback on the person's own
text, or one from someone the agent doesn't answer.

`imessage.tapback` takes `reaction` (`love`, `like`, `dislike`, `laugh`,
`emphasize`, `question`, or one emoji) and puts it on the person's latest
text, or with `text`, on their newest text that says those words.

It works only in an iMessage conversation, on the texts of the person it
is with. From anywhere else, a phone call included, it refuses and says
why. It is `safe`, since a tapback in the chat the agent is already
answering in is less than a reply. To be asked first anyway, raise it in
the plugin block, as for `imessage.send_file`. A call that runs again after
a restart puts its tapback on once. When Photon refuses one, the tool fails
with Photon's reason. An agent with a `tools` list needs it on it.

The agent can't place stickers: Photon 2.0 refuses a sticker sent on
iMessage.

## Your number in each chat

On Photon's shared iMessage line, each person is given their own number
from the pool, so two people can text the same agent on two different
numbers. The plugin reads the project's shared-line assignments and starts
each text with a note saying which one this person uses, such as `[They
text you at +15551110001: your number in this chat.]`, so a contact card
or a "text me at" the agent sends carries the right number. Tapbacks and
edits don't carry the note.

The list is read when the line starts (waiting at most 3 seconds) and
again after an hour, or, at most once a minute, when someone not on it
texts. A text never waits for that read: the next one has the answer. An
hour-old number still serves while the list is read again. No note is
added for someone with no assignment, on a dedicated line (which has
none), or when the key can't read assignments. That last case is logged
once, and the plugin doesn't ask again until the daemon restarts. A failed
read is logged once and tried again a minute later.

## Inline replies

When the person uses Reply on one of the texts in the chat, the agent's
turn starts with a note quoting it, such as `[Replying to your text: "Want
me to book the 7pm table?"]`, and then their words. A reply to their own
text says `their own earlier text`, and a reply to a photo or file says
so. The quote is cut to 160 characters. If Photon can't find the text in
10 seconds, or the text isn't in this chat, the note says the reply was to
an earlier text that couldn't be looked up, and the log says why. Later
texts in the chat wait while the plugin looks, so turns still start in the
order the texts were sent.

When the agent answers a text and the person has texted again since, the
answer's first text is sent as a reply to the text it answers, so it's
clear which one it means. The rest of the answer goes out as ordinary
texts. An answer whose turn read the newer texts too isn't attached to
anything. Words the agent says before a tool can be attached only before
its first tool runs, since a newer text may join the turn at a tool step.
This only happens over iMessage: Photon can't attach a reply to an SMS
text. If Photon refuses a reply, the same text goes out as an ordinary
one, and the person gets one copy.

## Formatting

Photon 2.0 sends iMessage text plain. Markdown bold, italics,
strikethrough and headings are taken out, and the words go as they read.
Markers inside a code block, inline code or the address a link names stay
as written, so `__init__` arrives unchanged. In a bare address, a pair like
`__a__` can still be read as emphasis; an address written as `<https://…>`
or as a link is kept whole. There are no message effects and no link
previews, so `imessage.effect` is gone and `linkPreviews` does nothing for
now.

## Where it keeps state

The plugin writes `<agentId>.v2.json` in its state directory under the
Stratus home. The file holds how far the agent has read its Photon project,
and where each person last texted it. Each write goes to a temporary file
that is renamed into place, and only you can read it. If the file can't be
read, the agent stays off iMessage and the log names the file. Remove it to
start reading from now on. Texts sent since it was last written won't be
answered.

## Limits

- No group chats.
- No outgoing stickers or message effects: Photon 2.0 refuses a sticker
  sent on iMessage (422 `UNSUPPORTED_CONTENT`). Tapbacks work both ways.
  A sticker the person places has not been checked on 2.0.
- On a shared Photon line the person sees the line's number, with no name
  or picture for the agent. They can save it as a contact.
- A file is read whole into memory before it is sent, up to 100 MB. What
  Photon takes per file hasn't been checked.
- A person counts as a principal only when Photon says the text came over
  iMessage (`platform: imessage`). How Photon 2.0 marks a text that fell
  back to SMS hasn't been checked.
- After a restart the plugin no longer knows a text's earlier words, so an
  edit to a text from before it says only that an earlier text was edited.
- If Photon won't resume from the stored read position, for example
  because it no longer keeps events that old, the agent stops reading and
  the log says why. Remove the state file and restart to read from now on.
- A project that has had no events at all when the agent first starts
  can't be resumed from before its first event: a text sent to it while
  the daemon is down, before any other, may go unanswered.
