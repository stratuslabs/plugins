# @stratusagent/plugin-vapi

A phone line to a Stratus agent, through [Vapi](https://vapi.ai). Vapi runs
the number, speech-to-text, turn-taking and text-to-speech. With a
[custom LLM](https://docs.vapi.ai/customization/custom-llm/using-your-server),
every caller turn comes to this plugin, so the agent answers with its own
soul, memory and tools.

> **Status: early.** 0.1.0 has taken real calls on a Vapi number through a
> Cloudflare Tunnel: the allowlist, passcode, talking and the summary
> afterward all worked, and 0.2.0's fixes come from those calls. The tests
> still use payloads written from Vapi's documentation, not recorded from a
> live call.

## How a call is checked

1. Vapi asks the plugin who answers (`assistant-request`). The request must
   carry a valid HMAC signature. A caller whose number isn't on the agent's
   `allowFrom` hears a refusal and the call ends. No agent turn runs.
2. An allowed caller gets an assistant the plugin builds for that call: the
   model is this plugin, recording and packet capture are off, and live
   listening is off.
3. Every caller turn arrives with the agent's `llmKey`. The caller is checked
   again. With `passcode: true`, nothing reaches the agent until the caller
   enters the right code on the keypad and presses #. Three turns without it
   end the call.

## On the call

- Each caller turn is a turn of the agent's, in one session per call. Its
  first message tells the agent it's on a phone call: short spoken
  sentences, no markdown, links or code (anything like that goes to a text
  channel with `message.send`). With `summaryTo`, it also tells the agent it
  gets one more turn after the call, so it can promise to send something
  then.
- The reply streams back as it's written, a sentence at a time. Markdown
  that slips through is read as plain words: a link by its text, an address
  as "a link", and a code block is left out with a short note. A key like
  `ABC-123` (a ticket id, or a name like GPT-4) is said without its hyphen,
  so the voice doesn't read it as "minus".
- While the agent works before saying anything, the caller hears a short
  filler, once per answer. When the agent starts a tool first, the filler
  goes out then and says what's starting: "Checking my notes." for a
  memory lookup (`memory.recall`), "Looking that up." for `web.*`,
  "Checking Slack." for a Slack `message.read` ("Checking messages." for
  another channel's), and "Give me a sec." for anything else. Hanging up
  gets none. With no tool started, the caller hears "Give me a sec." after
  `fillerAfterSeconds` of silence. A background task's tools run in
  another session, so they don't choose the words. Once the agent has said
  something, there's no filler.
- After `handOffAfterSeconds` without a word from the agent, the caller
  hears that it's still working, and the turn goes on. What it says after
  that is spoken through the call's control URL when it ends, and the
  caller can talk over it as over any other answer.
- When a background task the agent started on the call finishes, its
  result reaches the agent as a turn of its own, and what the agent says
  then never cuts in. It isn't said while the caller is talking or the
  agent still is, and it waits for a pause: about 3 seconds after the
  agent's last words would have been spoken, or 15 when those words asked
  the caller something. Then it goes out through the control URL, results
  that landed meanwhile in the same breath, and the caller can talk over
  it. If the caller speaks first, it
  isn't said: the agent is told they haven't heard it, answers them first,
  and adds the update in a sentence if it still matters.
- With a [voice layer](#a-voice-layer-for-the-wait), the filler and the
  handoff line are made for the moment by a fast model instead of being
  fixed.
- Vapi can hold streamed text back until more of it comes, so a short
  sentence before a wait would only be heard with what follows. The plugin
  sends Vapi's [flush token](https://docs.vapi.ai/assistants/flush-syntax)
  right after a filler, and after anything else the agent says once
  it goes quiet for half a second (a tool running, say), so Vapi speaks
  what it has. Vapi doesn't speak the token itself, unless
  `voice.chunkPlan.enabled` is `false`: with that set, the plugin sends
  none.
- Talking over the reply doesn't stop the turn. The rest of that reply stays
  in the session, unsaid. Saying only "stop" stops the call's running turn
  and its background tasks.
- Nothing can be approved on a call. A tool that needs approval is denied at
  once.
- The agent can hang up with the `call.hangup` tool, when the caller asks it
  to or the call is clearly over. The caller hears what the agent has said
  so far, then its `goodbye` ("Goodbye." if it gives none), and Vapi ends
  the call after that. Nothing the agent writes after the tool is said, and
  what the caller says before the line drops starts no turn. The agent's
  turn goes on, so it can still post with `message.send`, and the summary
  turn still comes. If Vapi won't take the request, the agent is told it
  didn't hang up and the call goes on. The tool is `safe`, so it never
  waits on an approval, and it works only in a call's own session. If the
  agent's soul lists its `tools:`, add `call.hangup` to the list.
- A request Vapi sends again never runs a second turn.
- Each request that waits on the agent writes one timing line to the
  daemon's log when its answer ends, in milliseconds from when the request
  came in: when the filler and the first sentence went out, when the answer
  ended and how (done, handed off, closed by Vapi, replaced by a newer
  request, hung up), and how many sentences it carried. It never carries
  what was said or the caller's number. For example:
  `vapi: call <id> to blair, turn timing: filler at 3004 ms, first sentence at 4120 ms, done at 6890 ms, 3 sentences.`
  A first sentence that went out well before the answer was done, but that
  the caller only heard at the end, points at something holding the reply
  back after it left the listener: a proxy or tunnel on the way, or Vapi
  itself, which the flush above is for.

## After the call

When Vapi reports that the call ended, the plugin writes one line to the
daemon's log: the call id, how long it lasted, Vapi's ended reason and the
number of caller turns. The line never carries anything that was said.

With `summaryTo`, the agent then gets one more message in the call's
session: the call has ended, so post a summary of it, with the decisions and
anything left to do, to that conversation with `message.send`. The session
holds every caller turn and every reply, so the agent writes the summary
from its own record. Vapi's transcript is never read. A turn that was still
running when the call ended finishes first, so the summary covers it.
Nothing more is said on the call once it has ended.

The agent posts the summary with its own `message.send`, and nobody can
approve anything on a call. If its approvals would ask before posting
there, the post is denied and the log says so. List the summary's channel
in the agent's `approvals.channels` (see
[Channels your agents may read and post in](https://github.com/stratuslabs/agent/blob/main/docs/guides/approvals.md#channels-your-agents-may-read-and-post-in)):

```jsonc
"approvals": {
  "agents": { "blair": { "channels": ["slack:T0123ABCD/C0123ABCD"] } }
}
```

The report may never arrive: Vapi sends it once and doesn't retry unless the
phone number's server has a `backoffPlan` (API only). If the daemon was down
or unreachable when the call ended, there's no summary for that call. Its
session is still there.

The listener serves only `POST /vapi/events` and
`POST /vapi/llm/chat/completions`, on 127.0.0.1 by default. How Vapi reaches
it (a tunnel or a proxy with HTTPS) is up to your deployment.

## Configuration

```jsonc
// ~/.stratus/config.json
{
  "plugins": {
    "@stratusagent/plugin-vapi": {
      "listen": { "host": "127.0.0.1", "port": 4131 },
      "publicUrl": "https://voice.example.com",
      "agents": {
        "blair": {
          "phoneNumberId": "<Vapi phone number id>",
          "allowFrom": ["+14155550123"],
          "passcode": true,
          "firstMessage": "Hi, it's Blair.",
          "voice": { "provider": "11labs", "voiceId": "<voice id>" },
          "transcriber": { "provider": "deepgram" },
          "maxDurationSeconds": 3600,
          "summaryTo": { "channel": "slack", "to": "C0123ABCD", "thread": "1700000000.000100" }
        }
      }
    }
  }
}
```

Settings at the top of the block are every agent's defaults, and
`agents.<id>` says what differs for one agent (a list there replaces the
default, it isn't merged). `listen` and `publicUrl` are for the whole plugin.

| Key | Default | What it does |
| --- | --- | --- |
| `listen` | `127.0.0.1:4131` | Where the plugin listens |
| `publicUrl` | required | The https origin Vapi reaches the listener at |
| `agents.<id>.phoneNumberId` | required | The Vapi number that rings this agent. One number per agent |
| `agents.<id>.allowFrom` | required | E.164 numbers that may call. An entry can be `{ "name": "Dylan", "number": "+14155550123" }` to name the caller (see [Calling in](#calling-in)) |
| `agents.<id>.passcode` | `false` | Ask for the stored keypad code before anything reaches the agent |
| `agents.<id>.firstMessage` | none | The greeting. With a passcode, it's said once the code is right |
| `agents.<id>.voice`, `transcriber` | Vapi's | Passed to Vapi as given. Leave `voice.chunkPlan.enabled` on (Vapi's default), or short sentences before a wait are heard late |
| `agents.<id>.startSpeakingPlan`, `stopSpeakingPlan` | Vapi's | When the agent may start talking after the caller stops, and what makes it stop when the caller talks over it. Passed to Vapi as given |
| `agents.<id>.maxDurationSeconds` | `3600` | Vapi ends the call after this |
| `agents.<id>.timeoutSeconds` | `20` | How long Vapi waits for the first words of an answer |
| `agents.<id>.fillerAfterSeconds` | `3` | Silence before the caller hears "Give me a sec." when no tool has started. `0` for no filler at all, a tool's included |
| `agents.<id>.handOffAfterSeconds` | `12` | Silence before the turn goes on without the caller waiting. Less than `timeoutSeconds` |
| `agents.<id>.vapiLogs` | `false` | Keep Vapi's call logs and transcript. Off by default: the agent's session is the record |
| `agents.<id>.summaryTo` | none | Where the agent posts a summary after each call: `channel`, `to` and, optionally, `thread`, as `message.send` takes them. Without it there's no summary |
| `agents.<id>.voiceLayer` | none | `url` (an OpenAI-compatible chat completions endpoint: https, or http on this machine) and `model` of a fast model that says the filler and handoff lines. See [A voice layer for the wait](#a-voice-layer-for-the-wait) |

If the agent starts answering while the caller is still mid-thought, or a
short "yeah" cuts it off, tune Vapi's turn-taking rather than the agent.
For example, `"startSpeakingPlan": { "waitSeconds": 0.8 }` makes Vapi wait
at least 0.8 seconds after the caller stops before the agent speaks (Vapi's
default is 0.4), and `"stopSpeakingPlan": { "numWords": 2 }` means the
caller has to say two words before the agent stops talking. Both objects go
to Vapi unchanged; see
[Vapi's speech configuration](https://docs.vapi.ai/customization/speech-configuration)
for every field.

Caller ID can be spoofed, so the allowlist alone isn't authentication. Use
the passcode.

## Secrets

The keys are the channel's, stored by the daemon and never readable by the
agent:

```sh
stratus channel set vapi --agent blair webhookSecret llmKey publicKey passcode
```

Name every secret the agent uses in that one command, because each run
replaces everything stored for the agent on `vapi`. A blank value stores
nothing, so leave out a name you have no value for: `passcode` without
`passcode: true`, and the optional ones below unless you use them. With a
private key and a Cloudflare Access token, for example:

```sh
stratus channel set vapi --agent blair webhookSecret llmKey publicKey passcode apiKey accessClientId accessClientSecret
```

- `webhookSecret`: the secret of the HMAC credential on the phone number's
  Server URL.
- `llmKey`: a long random string you make up. The plugin hands it to Vapi
  with each call, and Vapi sends it back on every turn.
- `publicKey`: your Vapi public key, used to speak on a call and end it
  through its control URL.
- `apiKey` (optional): your Vapi private key, used only to check the phone
  number's settings when the daemon starts.
- `passcode`: 4 to 12 digits, when `passcode` is `true`.
- `accessClientId` and `accessClientSecret` (optional, both or neither): a
  Cloudflare Access service token. The plugin adds them to every model
  request as `CF-Access-Client-Id` and `CF-Access-Client-Secret`.
- `voiceKey` (optional): the API key for `voiceLayer`'s endpoint. Without
  it, an agent with a `voiceLayer` on a remote endpoint keeps the fixed
  lines, and the daemon's log says so when it starts.

## A voice layer for the wait

The caller hears fixed lines while the agent works: "Give me a sec." and
"I'm working on that and I'll tell you when it's done." With `voiceLayer`,
a fast model with no tools says those lines instead, in its own words for
what the caller just asked, while the agent answers on its own model as
always.

```jsonc
"voiceLayer": { "url": "https://api.openai.com/v1/chat/completions", "model": "gpt-4.1-mini" }
```

- When a caller turn comes in, the plugin asks the voice model for one
  short line that acknowledges it ("Sure, let me look at the board."). It's
  said where the filler would be: when the agent starts a tool, or after
  `fillerAfterSeconds` of silence. Once the agent has said something,
  nothing is.
- Shortly before the handoff (two seconds, or half the wait if that's
  shorter), it asks for a line about what the agent is still doing, from the
  tools it started ("I'm still going through my notes."). The caller hears
  that, then "I'll tell you when it's done."
- When the agent has handed work to a background task, the voice model also
  hears what that work is doing now, until the last task ends. So when the caller asks
  how it's going, the line can say "I'm still searching the web for that."
  This needs Stratus 0.15.5 or later (see below).
- The voice model never answers. Every caller turn goes to the agent as
  before, and the agent's own words are the answer. The model is told not
  to state facts or results, and a line over 120 characters isn't said.
- A line that isn't back in time, an error, or no line at all leaves the
  fixed line in its place. A failure is logged once per call, without the
  key. A request whose answer ends cuts off what it still asked for.
- Each caller turn that waits on the agent asks for one line, and one more
  at a handoff.

What the voice model sees: the last few turns of the call after the
passcode (the caller's words and the agent's replies, never the keypad
code) and what the agent and its background tasks are doing, in a few
plain words ("checking notes", "reading a file"). Never the agent's memory,
notes, tool inputs or results. That's still the call going to one more
provider, so pick one you'd trust with it. Pick a fast model without long
reasoning: the line has a second or two to come back.

Those words come from the tools themselves, through Stratus's activity
feed (0.15.5 and later), so a tool from any plugin says what it's doing and
a tool without words reads "using <tool name>". On an older Stratus, the
plugin names a few tools itself ("checking notes", "searching the web",
"reading Slack") and calls the rest "using <tool name>", and background
tasks aren't heard.

## Setting up Vapi

The plugin never changes your Vapi settings. In Vapi's dashboard:

1. Under Integrations, Server Configuration, add a custom credential of type
   **HMAC** with your `webhookSecret`: algorithm SHA256, signature header
   `x-signature`, timestamp header `x-timestamp`, timestamp included,
   payload format `{timestamp}.{body}`, hex encoding, no signature prefix.
2. On the phone number, leave the assistant empty and set the Server URL to
   `<publicUrl>/vapi/events` with that credential. With a Cloudflare Access
   token, add its two headers there too.

With `apiKey` stored, the daemon's log says at start whether the number
sends its calls to the plugin.

### When the daemon can't answer

If the listener is down or unreachable, Vapi's request for an assistant
fails and the call ends in silence. A `call.ending` hook on the phone number
makes Vapi say something instead
([phone number hooks](https://docs.vapi.ai/phone-numbers/phone-number-hooks)).
Hooks are set through Vapi's API, not the dashboard:

```sh
curl -X PATCH "https://api.vapi.ai/phone-number/<phone number id>" \
  -H "Authorization: Bearer <your Vapi private key>" \
  -H "Content-Type: application/json" \
  -d '{
    "hooks": [{
      "on": "call.ending",
      "filters": [{ "type": "oneOf", "key": "call.endedReason", "oneOf": ["assistant-request-failed"] }],
      "do": { "type": "say", "exact": "Blair isn't reachable right now. Please try again later." }
    }]
  }'
```

A call that is cut off because the daemon stopped isn't resumed. Call back
and you get a new session.

A restart between turns doesn't cut the call off: Vapi keeps it up, and the
next turn reaches the restarted daemon in the same session. A caller who
already entered the passcode isn't asked for it again. The plugin finds the
right code in the call's own conversation, which Vapi sends with every turn,
as long as it came within the first three tries. Otherwise the caller is
asked for the code as on a new call.

## Reaching the listener through a Cloudflare Tunnel

The plugin listens on loopback. Vapi needs a public HTTPS address that
carries its requests to that one port, streaming. One way to do that from a
machine that shouldn't open a listening port is a named
[Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/)
for one hostname, behind Cloudflare Access, so a request without your
service token never leaves Cloudflare's edge:

1. Create the tunnel and its hostname, and map that hostname to the plugin
   only:

   ```sh
   cloudflared tunnel create stratus-voice
   cloudflared tunnel route dns stratus-voice voice.example.com
   ```

   ```yaml
   # ~/.cloudflared/config.yml
   tunnel: <tunnel id>
   credentials-file: /path/to/<tunnel id>.json
   ingress:
     - hostname: voice.example.com
       path: ^/vapi/
       service: http://127.0.0.1:4131
     - service: http_status:404
   ```

2. In Cloudflare Zero Trust, create a service token (Access controls,
   Service credentials, Service Tokens) and an Access application for
   `voice.example.com` whose policy has the **Service Auth** action and
   includes that token.
3. Store the token's two values with the plugin's other secrets, so it adds
   them to every model request Vapi sends. They go in the same
   `channel set` as the rest (see Secrets), with every value entered again:
   a run naming only these two would replace the others and the line would
   never come online.

   ```sh
   stratus channel set vapi --agent blair webhookSecret llmKey publicKey passcode accessClientId accessClientSecret
   ```

4. Add the same two values as `CF-Access-Client-Id` and
   `CF-Access-Client-Secret` headers on the phone number's Server URL in
   Vapi, so the events reach the plugin too.
5. Set `publicUrl` to `https://voice.example.com`.

A tunnel set up this way passed the plugin's streamed answers through as
they were written, a piece at a time, when we timed one. If replies still
arrive all at once, time them on both sides of the tunnel first.

## Calling in

Only a number on the agent's `allowFrom` gets through. Anyone else hears
"Sorry, this line can't take your call." and no turn runs. Caller ID can
be spoofed, so set `passcode: true` and store a code: the caller hears
"Please enter your passcode, then press pound.", types the code and `#`,
and only then hears the greeting. Three tries without the right code end
the call. The code never reaches the agent.

The agent hears who's calling as the last four digits of the number. If
the caller is named in `allowFrom` (`{ "name": "Dylan", "number":
"+14155550123" }`), it hears the name instead, and that `message.send`
takes the name as `to` on a text channel that lists them by the same name,
such as plugin-imessage-photon with the same person named there. Then
"text me after the call" works without the number ever reaching the
agent. A name is up to 40 letters, digits, spaces, dots, apostrophes or
hyphens, with a letter in it, and is one caller's.

## What Vapi keeps

Vapi hears the call: the audio, its transcription and the spoken replies
pass through it. Recording, packet capture and live listening are off for
every call the plugin answers. Vapi's call logs and transcript are off too,
since the agent's session is the record of the call. Set `vapiLogs: true`
to keep them, for example while debugging a first call, and turn it off
again afterward.
