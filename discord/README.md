# @stratusagent/plugin-discord (in progress, not published)

A Discord channel for Stratus: each agent answers as its own Discord bot in
DMs and in guild channels you allowlist. The plan and its decisions are in
the private plans repo (roadmap/20, V1 section).

## Needs

Stratus 0.14 or later. On Stratus 0.15.0 or later
([stratuslabs/agent#728](https://github.com/stratuslabs/agent/pull/728)), an
approver's yes on a prompt that showed the whole call is also recorded as
theirs, which is what lets a schedule set after the agent read outside content
have its prompt count as their request. An older daemon ignores that part, and
its approvals still settle calls.

## Setup (as built so far)

1. Create one Discord application per agent. Under Bot, turn on
   "Message Content Intent".
2. Store its token as the channel's transport secret, never as an agent
   credential: `stratus channel set discord --agent <id> botToken`.
3. Enable the plugin. Settings at the top of the block apply to every agent;
   `agents.<id>` replaces a key for one agent (lists are replaced, not
   merged). Everything is a Discord id, never a name:

```jsonc
"@stratusagent/plugin-discord": {
  "enabled": true,
  "allowFrom": ["<your user id>"],   // who may DM the agent
  "approvers": ["<your user id>"],   // required: who may answer its approvals
  "guilds": { "<guild id>": {} },     // guilds it works in; mention needed by default
  "agents": { "ava": { "guilds": { "<guild id>": { "channels": { "<channel id>": { "requireMention": false } } } } } }
}
```

4. Invite each bot to its guilds with View Channels, Send Messages, Send
   Messages in Threads, Create Public Threads, Read Message History, Attach
   Files and Add Reactions. Without Create Public Threads it answers a
   mention in the channel, as a reply. Replying to one of those answers
   (Discord's Reply) carries that conversation on, after a restart too; a
   new mention there starts a new one.

Every agent with a stored token is on Discord; one with no approvers in
either place fails the load with its name.

## Built

- Config, admission (who and where the bot answers), session routing (DM,
  thread, a top-level mention opening a thread) and chunking to Discord's
  2000-character limit, at line breaks and then between words (never inside
  inline code, a link or a formatting span that fits, nor through an emoji).
- The Gateway connection (`@discordjs/ws`: heartbeats, resume, reconnect; a
  refused token or Message Content intent fails with what to fix) and REST
  sends (`@discordjs/rest`: posts that ping nobody and show no link
  previews, edits, deletes, typing, a thread per conversation).
- The plugin entry point and adapter: each admitted message is a turn on
  its session, with the sender's trust label (`user` for a principal,
  `unknown` for anyone else, including other bots).
- Streaming: the first words post at once, then edits at most every 1.5s.
  Words before a tool call stay as their own message, a running tool shows
  as `⚙ name…`, a long reply continues in new messages, and the final reply
  replaces the streamed text.

- Approvals: a gated call in a Discord conversation is asked there, with
  Allow once / Always allow / Deny buttons (no Always where nothing would be
  remembered). Only the agent's approvers can decide; anyone else is told
  privately and the request stays pending. Every ending rewrites the prompt
  without buttons. A request from another surface's conversation is left
  to that surface. A yes on a prompt that showed the call's whole input is
  sent as shown in full (`shownInFull`); one whose arguments were cut, past
  1,400 characters, is not.
- Stop: an approver sending `stop` in a DM or thread, or as a reply to an
  answer in a channel, ends the running turn, which keeps what it said and
  adds who stopped it. With nothing running, `stop` is an ordinary message.

- Destinations and reads: `message.send` and schedules post to
  `discord:<channel id>` (with `thread` naming a thread in it, or a message
  to reply under), and `message.read` reads a channel or one thread in it.
  Both stop where admission stops: a server under `guilds`, only its listed
  channels when it lists them. A DM is a destination only when it is with
  someone in `allowFrom` or `approvers`, and is never read. Ids only.

- Restarts: a message sent while the daemon was down (or reconnecting
  after Discord dropped the session) is answered once it is back. Each
  conversation's read position is kept in the plugin's state directory
  (`positions.json`); a message being answered holds it until its answer
  is out, and one that reached a daemon on its way down is told so and
  kept. A turn still running when the channel stops gives up its reply
  there: nothing more is posted for it, and the next start answers it from
  the session. A host that gives plugins no state directory keeps no read
  position, so neither kind is answered later, and the plugin warns that
  it isn't. Only conversations the agent has answered in are read, back at
  most a day and 200 messages each.

- Turns it didn't start: when a turn on a Discord conversation's session
  finishes and this channel wasn't showing it (another surface ran it, or
  a restart's recovery finished it after an approval), its reply is posted
  there as messages of their own, under the conversation's first message
  when it was answered in the channel. A message read again after a
  restart that was waiting on that same turn doesn't post the reply a
  second time, unless the first post failed. Only the reply text: such a
  turn's files aren't posted, and a failed one gets no note.

- Attachments sent to the agent: an image the model can take (PNG, JPEG,
  GIF, WebP, within core's size, pixel and count limits) goes with the
  turn as an image, and a small UTF-8 text file (100 KB each, 200 KB a
  message) is read into it. Anything else is named, with why it wasn't
  read, so the agent says it has only the name. Files are fetched only once
  a message is admitted, only from Discord's CDN over https, without the
  bot token, within 30s a message.

- Files the agent sends: a file a tool made during a turn (an ok result's
  `file` or `files`) is uploaded into the conversation in its place, below
  what was said before the tool and above what comes after, and a
  `message.send` destination takes uploads too. Up to 10 MB a file, the
  most Discord takes from a bot in a server with no boosts; a failed upload
  is logged and the turn goes on. The file is sent only as itself: a
  symbolic link at its name, a file with a second name (a hard link) or
  anything but a regular file is refused with the reason in the log, since
  the daemon reads it and the agent's shell could have put a link to a
  file the agent may not read in its place.

- Posts a tool returns: a tool's ready-made message (an ok result's
  `post: { text }`, the convention plugin-json-render's `chat.card` uses)
  shows as its `text`, in its place after that result's files. Slack's
  blocks (`post.slack`) aren't shown here, a post in an `external` result
  isn't posted, and like everything the agent writes it pings nobody. A
  refused post is logged and the turn goes on.

- Messages that may need no answer: in a thread, a person's message that
  doesn't mention the agent, or another agent's bot naming it, is
  reply-optional, as on Slack. The agent answers a question or a request,
  and may stay silent on a thanks or an acknowledgment. Such a turn streams
  nothing and shows no tool status while it runs (it may be writing the
  silent answer); its answer goes up when it ends, and a file or post a
  tool returns goes up when it arrives. One that ends silent posts nothing,
  not `(no reply)`, and may leave a reaction on the message instead (👍,
  😆, ❤️ or 🎉, whichever it named). Without Add Reactions there, it stays
  plain silence and the warning log says so once per channel. A DM, a
  person's mention and a message that opens a thread are always answered.
  Reply-optional turns need Stratus 0.14.3 or later, and reactions 0.14.10
  or later.

## Not built yet

Saving a large text file someone sends to the agent's workspace instead of
naming it: that needs the host's tainted-write ledger, which plugins don't
get.

## Connecting

Each bot connects on its own when the daemon starts. One that can't reach
Discord, or gets no answer in a minute, tries again after 5s, 15s, 1m, then
every 5m, until it connects or the daemon stops; the warning log says when.
A refused token or intent isn't retried, since it would be refused again.
Once connected, `@discordjs/ws` resumes or reconnects after a drop.

`@discordjs/ws` is pinned to 2.0.4: stopping works around a reconnect loop
in it (stratuslabs/plugins#20) using library internals, and the "closing
while Discord is unreachable" test checks that still holds after a bump.
