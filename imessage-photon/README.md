# @stratusagent/plugin-imessage-photon

Text a Stratus agent from your phone over iMessage, on a line
[Photon](https://photon.codes) hosts. You don't need a Mac, an Apple ID for
the agent, or a public URL. The daemon connects out to Photon, and texts
arrive over that connection.

The plugin is built on Photon's Stable platform (Spectrum) and talks to it
through Photon's Advanced iMessage SDK (`@photon-ai/advanced-imessage`)
over gRPC.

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
  approval answer or `stop`), the plugin marks the chat read, so the sender
  sees "Read" while the agent works. On iMessage this marks the whole chat
  read. A text the plugin refuses stays unread.
- **`stop`.** When an approver texts `stop` during a turn in their chat,
  the turn ends.
- **Nothing lost across a restart.** Photon keeps a numbered log of each
  line's events. The plugin stores how far it has read each line. At the
  next start it replays the log from there, so texts sent while the daemon
  was down are answered, and none is answered twice. Every text goes out
  with an id its retries reuse, and each text of a reply keeps its id
  across a restart, so when Photon gets a text twice it keeps one copy. A
  reply cut off by a restart is finished at the next start from the
  session: the texts that went out aren't repeated, and the rest are sent. Catch-up
  skips texts older than `replayCapHours` (default 24) and logs them.
- **`message.send` and schedules.** The agent can text its principals and
  approvers first, and nobody else. On a shared-pool line the person has
  to have texted the agent once; the chat they used is remembered across
  restarts.
- **Photos and files you send.** Each is downloaded from Photon once the
  text is admitted. A JPEG, PNG, GIF or WebP photo reaches the turn as an
  image, and so does a sticker sent on its own, which the agent is told is
  a sticker. An iPhone photo in HEIC is made a JPEG first, at most 2048
  pixels a side, with macOS `sips`. On another host it can't be converted,
  so the agent gets its name and says it can't see it. Under
  `admit: "anyone"`, a stranger's HEIC photo isn't decoded on the host at
  all; only principals' photos are. A small UTF-8 text
  file (Markdown, CSV, JSON and the like, up to 100 KB each and 200 KB a
  text) is read into the message. Anything else, or anything over the
  caps (core's for images, 25 MB for a HEIC photo before it's converted)
  or not downloaded within a minute, reaches the agent by name with the
  reason. A Live Photo's video and voice memos aren't read. While a text's
  files download, later texts in that chat wait, so turns start in the
  order the texts were sent. A file still downloading when the daemon
  stops is read again at the next start.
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

## Set it up

1. Create a project at [app.photon.codes](https://app.photon.codes) and
   give it an iMessage line. On the Free and Pro plans the line comes from
   a shared pool: the number can differ per person, and there are no group
   chats. Business gives you one dedicated number. The project id is a
   UUID. A `pho_prj_` id is a Photon 2.0 (Beta) project, which this plugin
   doesn't use.
2. Install and enable the plugin in `~/.stratus/config.json`:

   ```jsonc
   {
     "plugins": {
       "@stratusagent/plugin-imessage-photon": {
         "enabled": true,
         "approvers": ["+15551234567"],
         "principals": ["+15551234567", "you@icloud.com"]
       }
     }
   }
   ```

3. Store the project id and secret for the agent that answers on the line.
   The command asks for each value and doesn't echo it:

   ```sh
   stratus channel set imessage-photon --agent ava projectId projectSecret
   ```

4. Restart the daemon (`stratus restart`), then text the line from a phone
   whose number or Apple ID is in `principals`.

Each agent has its own Photon project. The texts sent to a line before the
agent's first start are history and get no answer.

## Configuration

Settings at the top are every agent's defaults. An entry under
`agents.<id>` replaces a setting for one agent. Lists replace each other;
they aren't merged.

| Setting | Default | What it does |
| --- | --- | --- |
| `approvers` | required | Phone numbers (E.164, like `+15551234567`) or Apple ID emails that may answer approvals by text and send `stop`. An approver who isn't a principal gets approvals in the chat they last texted the line from, though the agent doesn't answer their texts. |
| `principals` | the approvers | Who the agent answers, and trusts as a user, when iMessage carries the text. |
| `admit` | `"principals"` | `"anyone"` also answers strangers, as `unknown`. |
| `replayCapHours` | `24` | Catch-up after an outage skips texts older than this. |

## Sending a file

`imessage.send_file` takes `path` (absolute, or relative to the agent's
workspace) and `to` (a principal's phone number or Apple ID email). Leave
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

On a shared-pool line, the person has to have texted the agent first.

## Where it keeps state

The plugin writes `<agentId>.json` in its state directory under the Stratus
home. The file holds the read position for each of the agent's Photon
lines. Each write goes to a temporary file that is renamed into place, and
only you can read it. If the file can't be read, the agent stays off the
line and the log names the file. Remove it to start reading from now on.
Texts sent since it was last written won't be answered.

## Limits

- A line added to the project while the daemon runs is picked up at the
  next restart.
- No group chats, and no reading of photos or files yet.
- A file is read whole into memory before it is sent, up to 100 MB, the
  most the Advanced iMessage SDK sends in one call. What Photon itself
  takes per file hasn't been checked.
- Photon's default quotas apply: 5,000 sent messages per server a day, and
  50 new conversations per line a day.
- If Photon refuses the stored read position, for example because the log
  no longer reaches back that far, the plugin starts again from the head of
  the log. It logs a warning that texts sent in between may go unanswered.
