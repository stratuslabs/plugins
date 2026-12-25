# Pager protocol v1

The contract between `@stratusagent/plugin-pager` and pager firmware. The
first device is a Waveshare ESP32-S3-ePaper-1.54: a 200×200 black-and-white
e-paper screen, a microphone, a speaker, two buttons and Wi-Fi.

If the plugin or the firmware needs the protocol to change, change this file
first and say so in the change. Don't let the two drift. `bin/pager-sim.js`
speaks exactly what this file says, so firmware can be checked against the
real plugin and the simulator's output.

The device is deliberately thin. It captures and plays 16 kHz PCM, draws
screens and reads buttons. Speech processing, agent routing and text shaping
all happen in the plugin.

## Connecting

One WebSocket per device at `ws://<host>:<port>/v1/device` (default port
8787). Beyond the LAN, the device connects to `wss://<host>/v1/device`
(port 443) through a TLS proxy in front of the plugin; the path, headers
and frames are the same.

- **Auth.** The upgrade request carries `Authorization: Bearer <token>` and
  `X-Pager-Device: <deviceId>`. A token is 32 random bytes, base64url (43
  characters). The plugin's config holds only its SHA-256. A bad or unknown
  pair gets HTTP 401 before any upgrade; the comparison is constant time,
  and an unknown device id costs the same as a known one. An address with 10
  failures in a minute gets HTTP 429 until the minute is up. Behind a proxy
  on the plugin's machine with `listen.trustProxy`, the address counted is
  the last `X-Forwarded-For` entry, the one that proxy added. Any other path
  gets 404, and a plain HTTP request gets 426.
- **One connection per device.** A new connection for the same device id
  replaces the old one, which is closed with code `4000`. Audio the old
  socket was in the middle of sending is discarded.
- **Welcome first.** The plugin sends nothing on a connection before its
  `welcome`. Until the device's `hello` is answered, the device counts as
  away: an alert waits in its queue, and a reply that is ready in that gap
  is kept as an alert.
- **Keepalive.** The plugin pings every 20 s and closes a socket that missed
  the last ping. The device reconnects with backoff: 1, 2, 5, 10, then every
  30 s.

Text frames are JSON objects with a `type`. Binary frames are always raw
audio: **PCM, 16-bit little-endian, 16 000 Hz, mono**, no header. Their
direction says what they are: device to plugin is microphone audio inside a
`listen.start` / `listen.stop` pair, and plugin to device is speech inside a
`speak.start` / `speak.end` pair. Only one stream runs in each direction at
a time.

Both sides ignore message types and fields they don't know, and a device
shows an `error` whose `code` it doesn't know by its `message`. v1 changes
are additive only. Anything breaking becomes `/v2/device`.

Every string the plugin sends is printable ASCII (0x20 to 0x7E), because the
device fonts cover nothing else: curly quotes become `"` and `'`, dashes
`-`, `…` `...`, accents are stripped (`é` is `e`), and emoji and anything
else outside ASCII are dropped. Line breaks become spaces.

## Device to plugin

| type | fields | meaning |
| --- | --- | --- |
| `hello` | `protocol: 1`, `fw`, `screen: { w, h, bpp }`, `avatarSizes: [200, 40]`, `battery?: { pct, mv, charging }` | First frame after connecting. Answered with `welcome`, then any approval still pending for this device, then every unacknowledged alert, oldest first. |
| `agent.select` | `agentId` | The person switched agents. Must be one of the device's agents; otherwise `error` `agent_not_allowed`. Remembered across restarts. |
| `listen.start` | `turnId`, `agentId` | Push-to-talk pressed. Microphone audio follows as binary frames of about 20–60 ms. Also selects `agentId`. |
| `listen.stop` | `turnId` | Released. The plugin transcribes and dispatches. A `listen.stop` for any other turn is ignored. |
| `listen.cancel` | `turnId` | Discard the audio. Nothing is dispatched. |
| `wake` | `turnId`, `agentId`, `reason: "power_on"` | The device was just switched on. Sent once, after the first `welcome` of a real power-on, for the agent selected last. The agent greets its owner (see below). `turnId` starts with `w`. |
| `approval.answer` | `approvalId`, `decision: "approve" \| "deny"` | Settle an approval. |
| `alert.ack` | `alertId` | The person saw it. The plugin drops it from the queue. |
| `status` | `battery?`, `rssi?` | Every few minutes. Informational. |

`turnId` is chosen by the device: 8–32 characters of `[A-Za-z0-9_-]`,
**unique for the device's lifetime**, so random rather than a counter that
restarts at boot. The plugin dispatches with `pager:<deviceId>:<turnId>` as
the idempotency key, so a turn sent again with the same `turnId` never runs
a second time: it gets the first one's reply.

A device that reconnects during a turn may send that turn's `listen.start`
again, with the same `turnId`. That is not a new press, and the audio after
it is ignored: the turn carries on, and its remaining frames come on the new
connection. While the agent is thinking, the device gets `state: thinking`
again at once, then the last `activity` it was sent, or `state: idle` if the
turn was already handed off (its answer then comes as an `alert`). Speech
that began on the old connection doesn't continue on the new one: the device
gets the `reply` again as text, then `state: idle`. If speech is cut off
while the device has no connection at all, the reply is kept as an `alert`
for its next `welcome`.

The device caps an utterance at 30 s. The plugin also stops taking audio for
a turn at 30 s (960 000 bytes) and treats that as `listen.stop`. A recording
with no `listen.stop` 35 s after its `listen.start` ends there: with audio it
runs as the turn, without any it is dropped. A `listen.start` for a new
`turnId` while a recording is still open drops the open one, so a stop lost
on the way never leaves the device busy.

One turn at a time per device, but a new push-to-talk takes over from the
last turn instead of waiting for it:

- **Thinking** (the agent hasn't answered): the old turn is handed off
  quietly. Nothing more is sent about it, and its answer arrives later as an
  `alert`.
- **Speaking**: its speech stops at once with `speak.end` for the old
  `turnId`, and no `state: idle` follows for it. Its screen text was
  already sent.
- **Still being transcribed** (a second or two): the new `listen.start`
  gets `error` `busy`.

After starting a new turn, the device should drop speech frames that arrive
before the next `speak.start`: a few of the old turn's may already be on
the way.

## Plugin to device

| type | fields | meaning |
| --- | --- | --- |
| `welcome` | `protocol: 1`, `agents: [Agent]`, `activeAgentId`, `time` (ISO 8601, to set the device clock) | Reply to `hello`. `activeAgentId` is the last one selected, else the device's `defaultAgent`. |
| `roster` | `agents: [Agent]` | The roster changed (a soul edited or removed). Sent after a roster reload. |
| `transcript` | `turnId`, `text` | What speech-to-text heard, at most 140 characters. Sent before dispatching, so the device can show "You: ...". An empty transcript gets `error` `nothing_heard` and no dispatch. |
| `state` | `turnId`, `agentId`, `state: "thinking" \| "speaking" \| "idle"` | Progress. A turn always ends with `idle` or an `error`. |
| `activity` | `turnId`, `agentId`, `activity` | What the agent is doing while the turn is `thinking`, in a few plain words such as `checking notes` or `searching the web`, at most 40 characters. Sent only when the words change: for the turn's own work, and for a background task the turn started. None comes after the turn's `reply` or once it has handed off. A device can show it under the thinking state, and one that doesn't ignores it. It needs Stratus 0.15.5 or later; with an older Stratus, none is sent. |
| `reply` | `turnId`, `agentId`, `screen` | The reply's screen text, at most 140 characters (empty for a turn that answered with nothing). |
| `speak.start` | `turnId`, `bytes?` | The reply's speech follows as binary frames of up to 16 000 bytes, sent with the first audio. `bytes` is the total, at most 1 920 000 (60 s), when it is known; streamed speech (ElevenLabs) leaves it out, and the device plays frames as they come until `speak.end`. |
| `speak.end` | `turnId` | All speech for the turn has been sent. |
| `alert` | `alertId`, `agentId`, `title`, `body`, `priority: "normal" \| "urgent"`, `at` | A message the device should show. `title` is at most 32 characters (the agent's name). `body` is at most 140, shaped like `screen`. Sent again at every `hello` until acknowledged. |
| `approval.request` | `approvalId`, `agentId`, `title`, `detail`, `approveLabel`, `denyLabel` | Shown under `agentId`'s avatar and name. `title` at most 40, a plain question such as `Send a message?`. `detail` at most 100, the call's arguments with the one that matters first, such as `Quote is $1,520; destination: slack C0123`. Labels at most 12. |
| `approval.resolved` | `approvalId`, `outcome: "approved" \| "denied" \| "expired" \| "elsewhere"` | Clear the prompt. `approved` and `denied` mean this device answered; `elsewhere` means someone else did (Slack, the dashboard, another pager) or it is no longer pending; `expired` means nobody did. |
| `error` | `code`, `message`, `turnId?` | Codes: `nothing_heard`, `agent_not_allowed`, `stt_failed`, `tts_failed`, `turn_failed`, `busy`. `message` is a status for the device's strip, at most 8 characters: `Silent`, `Denied`, `STT fail`, `TTS fail`, `Failed`, `Busy`. A turn that fails after `transcript` gets `error` with its `turnId` and no `speak.*`. |

`Agent` is `{ id, name, avatar }`. `avatar` holds:

- the theme the roster carries (`seed`, `hue`, `palette`, `style`, from
  `generateAvatarTheme` in `@stratusagent/agents`), for the generated tile;
- when the agent has an image, `bitmaps`, keyed by size
  (`{ "200": "<base64>", "40": "<base64>" }`), each packed as below, and
  `hash`, the first 16 hex characters of a SHA-256 over the source image,
  its kind and its tuning, so the device can keep bitmaps in flash and skip
  redrawing when nothing changed.

A 200 px bitmap is 5 000 bytes before base64.

### A voice turn, end to end

```
device                                   plugin                                 gateway / agent
listen.start {turnId, agentId} ───────▶
<binary pcm>… ────────────────────────▶ buffer
listen.stop {turnId} ─────────────────▶ stt ──▶ transcript {text}
                                        state thinking
                                        dispatch(session = (device, agent), idempotencyKey) ──▶
◀── activity {activity}…                                         (what it is doing, as it changes)
                                                                                 reply text ◀──
◀── reply {screen}                      tts
◀── state speaking, speak.start {bytes}
◀── <binary pcm>…
◀── speak.end, state idle
```

The device plays audio as it arrives. It has 8 MB of PSRAM, so it can buffer
a whole 60 s reply, and the plugin doesn't pace frames.

A turn that is still running after `handOffAfterSeconds` (default 15, 0
never) lets the device go: it gets `reply` with the screen "Still working on
it. The answer will come as an alert." and `state: idle`, can start another
turn at once, and the answer (or what went wrong) arrives later as an
`alert`.

If the device is gone when the reply is ready, the reply is queued as an
alert instead. So is the reply of a pager turn the daemon finished after a
restart.

### A wake greeting

`wake` runs like `listen.stop` with no audio: no speech-to-text and no
`transcript`. The plugin dispatches into the (device, agent) session with
the idempotency key `pager:<deviceId>:<turnId>` and a note instead of
anything said:

> (Not something anyone said: the pager was just switched on. It's 9:12 on
> Saturday morning. Greet Dylan in a few words, like 'Morning Dylan' or
> 'Morning, what are we working on?'. One short spoken sentence, nothing
> else.)

The time is the host's local time, or `timeZone` in the config (a cloud
host runs on UTC). The name is the device's `owner` when it is a principal;
otherwise the note says "them". The answer comes as any turn's does:
`state: thinking`, `reply`, `speak.*`, `state: idle`.

A greeting never ends in an `error` or an `alert`, and the device never
shows an error for one:

- `greetOnWake: false` on the device, or a `reason` other than `power_on`:
  `state: idle` for the `turnId` at once, nothing dispatched.
- A greeting that fails, or is still running after `handOffAfterSeconds`:
  `state: idle`, with no screen text, and its answer is dropped.
- Push-to-talk during a greeting takes over as it does from any turn
  (thinking: dropped quietly; speaking: `speak.end`). A greeting's answer is
  never kept as an alert.
- A `wake` while a turn is running or a recording is open gets `error`
  `busy`; a greeting never takes over a turn.
- A `turnId` that doesn't start with `w` gets `error` `turn_failed`; an
  agent the device doesn't carry, `agent_not_allowed`.

The note is still stored as the session's user message, framed as an event
rather than words. Keeping it out of the transcript altogether needs core
support for channel guidance (AGT-416).

### Sessions

One session per (device, agent): core's `channelSessionKey` with channel
`pager`, team `local` and the device id as the conversation
(`pager:blair:local:pager-1`). The agent is told it is a direct conversation
and, for a principal device with an `owner` in the config, with whom.
Talking to Scout on the pager continues the
pager-Scout conversation across turns and restarts. An agent's own alert to
the pager, sent from another session (a schedule, Slack), is heard in that
session too, so a follow-up question has it in context.

## Alerts

- `message.send` and schedule reports address a pager by its device id
  (`{ "channel": "pager", "to": "pager-1" }`). The device must exist and
  carry the agent, or the send is refused when it is made, not later.
- Every alert is queued on disk under the plugin's state directory and sent
  at once if the device is connected. Past `alerts.queueLimit` (default 50)
  the oldest unacknowledged alert is dropped, with a warning in the log.
- On `hello`, unacknowledged alerts are sent oldest first. Each stays until
  `alert.ack`.
- `priority` is always `normal` in v1: nothing in the channel contract lets
  an agent mark a message urgent yet.
- No edits and no files: an alert is posted whole.

## Approvals

- A call parked on a person, for an agent a device carries, is shown on
  that device when the device is one of the agent's approvers, wherever the
  call came from (the pager, Slack, a schedule). A call delegated to another
  agent is shown on a device that carries and approves for the agent that
  delegated it.
- The device draws the agent's avatar and name above the prompt, so the
  title is the question alone: `Send a message?`, `Run a command?`,
  `Write a file?` and so on for the common tools, `Use <tool>?` for any
  other. A delegated call's title names the agent making it
  (`Nova: Run a command?`). The detail leads with the argument a person
  decides on (a message's text, a command, a path), then the others as
  `key: value`.
- `approve` settles it as allow once and `deny` as deny, with
  `pager:<deviceId>` as the actor. Nothing is ever remembered from a pager
  answer: there is no "always".
- `shownInFull` is true only when every argument fit, unchanged, in
  `detail`. A cut or transliterated prompt still settles the call; it just
  never vouches for it.
- When the approval settles anywhere else first, the device gets
  `approval.resolved` with `elsewhere` (or `expired`).
- A prompt is never queued for later. A device that reconnects while an
  approval is still pending is shown it again after `welcome`; one that
  stays offline leaves the approval waiting wherever else it can be
  answered.

## Avatars

Each agent's avatar is an image the operator points at in the plugin's
config (`agents.<id>.epaperAvatar` or `agents.<id>.avatar`): an `https://` or
`http://` URL, or an absolute path. The device never decodes images.

- **`epaperAvatar`: art drawn for e-paper (preferred).** 1-bit black and
  white, ideally exactly 200×200, the full screen. Used as drawn, with no
  dithering: alpha flattened onto **white**, then thresholded at 128. An
  exact integer upscale (a 400×400 export of 200×200 art) is
  box-downscaled by that factor first. Smaller sizes, and art that isn't 200
  square, go through the conversion below from step 2, with its `focus` and
  `smallZoom`.
- **`avatar`: any color image (fallback).** Converted with the pipeline
  below.
- Neither: no bitmaps, and the device draws the generated tile from the
  theme.

**Fetching.** At start and on every roster reload, with a 10 s timeout, at
most 5 MB, PNG, JPEG, WebP or GIF (first frame) only, checked by the file's
own bytes. The source and each converted bitmap are cached under the
plugin's state directory, keyed by the source's SHA-256 with the size, kind
and tuning. A failed fetch uses the cached source with a warning; with
nothing cached, the agent has no bitmaps.

**Conversion.** The reference pipeline:

1. Flatten any alpha onto black (onto white for `epaperAvatar`). With
   `avatarTuning.background: "white"`, a cut-out's transparent parts end on
   white paper instead: the subject alone sets the auto-contrast, and the
   transparency becomes paper after the tone steps, before dithering.
2. Crop to a square centred on `focus` (fractions of width and height,
   default `[0.5, 0.4]`). The side is `min(w, h) / zoom`, kept inside the
   image. `zoom` is `zoom` (default 1.0) above 64 px and `smallZoom`
   (default 1.8) at 64 and below: at 40 px a whole portrait loses the face.
3. Rec. 601 luma, resized to the target size with Lanczos.
4. Auto-contrast, cutting the darkest and lightest 1%.
5. Levels: at or below `black` (default 50) is 0, and the rest stretches to
   0–255.
6. Gamma: `v = 255 * (v / 255) ^ gamma`, default 0.8.
7. Atkinson dithering at 128, left to right and top to bottom: 1/8 of the
   error to (x+1, y), (x+2, y), (x-1, y+1), (x, y+1), (x+1, y+1) and (x, y+2).
8. Pack row-major, 8 pixels per byte, most significant bit first, **1 =
   black (ink)**. A row whose width isn't a multiple of 8 is padded to a
   whole byte.

The `black` point turns a dark background into solid ink instead of dither
noise, so a face stands out. Art on a light background may want `black: 0`
and a higher `gamma`; that is what `agents.<id>.avatarTuning` is for.
Output is close to the Python reference in the firmware repository, not
bit-identical: resamplers differ slightly and dithering amplifies that.

**Sizes.** The device lists the sizes it wants in `hello.avatarSizes` (this
device: `[200, 40]`, the full-screen agent view and the alert and approval
headers). Sizes above 200 are ignored, and at most four are rendered. The
device lays a 20 px status strip, white on black, over the bottom of the
200 px avatar, so art should keep its bottom 20 px free of anything
important.

`pager-setup avatar <file-or-url> --size 128 --out preview.png` writes
what the device will draw, scaled up, as ink on grey paper.

## Speech

Behind two functions in `lib/speech/`, one file per provider:

```js
// stt: (pcm16le Buffer, { agentId, sampleRate: 16000, language? }) => Promise<{ text }>
// tts: (text, { agentId, voice?, sampleRate: 16000 }) => Promise<Buffer /* pcm16le mono */>
```

- **`local`** (the default; nothing leaves the machine): speech-to-text runs
  whisper.cpp's `whisper-cli` with the model in `speech.stt.model`;
  text-to-speech runs macOS `say`. Files live in a private temporary
  directory and are deleted when the call ends, failed or not. macOS only
  for text-to-speech.
- **`openai`**: OpenAI's transcription and speech endpoints, speech
  requested as 24 kHz PCM and resampled to 16 kHz. The key is a transport
  secret of the pager channel, the daemon's own and never an agent's:
  `stratus channel set pager --agent <agentId> openaiKey`.
- **`elevenlabs`** (text-to-speech only): ElevenLabs' streaming endpoint,
  asking for `pcm_16000`, the pager's own format, so audio is forwarded as
  it arrives. `agents.<id>.voice` is the ElevenLabs voice id, and the model
  defaults to `eleven_flash_v2_5`. The key is a pager channel secret
  (`elevenlabsKey`); one stored under any pager agent serves every agent
  that has none of its own. If ElevenLabs fails before any audio (network,
  quota, a bad voice id), the turn is spoken with local `say` instead
  (`agents.<id>.fallbackVoice`, else a picked voice) and a warning is
  logged; one that fails partway ends where it stopped. The fallback is on
  by default on a Mac (`speech.tts.fallback`).
- **`fake`**: for tests and the simulator. A WAV in `speech.stt.fixtures`
  with a `.txt` beside it is heard as that text; silence as nothing;
  anything else as a sentence giving its length. Speech is a short tone.

Each agent can have its own voice (`agents.<id>.voice`): a `say` voice name
for `local`, an OpenAI voice for `openai`, a voice id for `elevenlabs`. A
`local` agent without one gets a voice picked from `say -v '?'`: Premium
first, then Enhanced, then standard, in `speech.tts.language`'s language
(default `en_US`; within a tier the exact locale first, then the language's
other locales), a different one per agent while they last, chosen from a
hash of the agent id. The pick is logged, and so is, once, how to install a
Premium voice when there is none.

Every provider's speech is shaped for the pager's small speaker before it
is sent: a high-pass filter at 250 Hz (the speaker can't reproduce bass,
and at full volume bass only distorts it) and light compression.
`speech.speaker` (`{ "highPassHz": 250, "compress": true }`) tunes or
turns off either.

## Replies that fit a pager

- Every transcript is dispatched after a short note saying it was spoken
  into a pager and that the answer is read aloud and shown on a tiny
  screen. It asks for one short sentence by default (under 15 words, the
  answer itself, no preamble or follow-up offer), more only when the person
  asks for details, and no markdown, lists, links or code. (Core has no channel-supplied reply
  guidance; this is the place a channel already uses for what an agent
  should know about a message.)
- `screen` is the reply with markdown removed, made ASCII, collapsed to
  single spaces and cut at a sentence end or a word to at most 140
  characters, ending `...` when anything was cut.
- Speech is the reply with markdown removed and nothing else changed, cut at
  a sentence end to about a minute (1 200 characters) before text-to-speech,
  and to 60 s of audio after it.

## Privacy and logging

- Audio, tokens and transcripts are never logged. Logs name device ids,
  turn ids, byte counts and timings.
- Audio is never kept. The transcript becomes the turn's message in the
  session, like any channel message.
- Plain `ws://`, so bind to a trusted local network only (`listen.host`).
  Anyone who can see the network's traffic can read a device's token and
  audio. For anything beyond the LAN, put a TLS-terminating proxy with a
  publicly trusted certificate in front and connect with `wss://`.

## Out of scope for v1

- A wake word (the device uses push-to-talk).
- Streaming speech-to-text and text-to-speech. Whole utterance in and whole
  reply out; the frames already allow streaming later.
- Opus or other codecs. PCM is fine on the LAN, and `hello` can negotiate
  later.
- More than one turn at a time per device.
- Images and files.
- Approving with "always".
