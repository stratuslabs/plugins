# @stratusagent/plugin-pager

**Experimental.** A pager channel for Stratus: a small handheld device on
your network talks to your agents by push-to-talk, shows their replies and
alerts, and answers their approvals. The first device is a Waveshare
ESP32-S3-ePaper-1.54 (200×200 e-paper, microphone, speaker, two buttons,
Wi-Fi).

- **Talk.** Hold the button and speak. The plugin transcribes it, sends it
  to the agent the device has selected, and answers with the reply on the
  screen and spoken aloud. Each (device, agent) pair is one ongoing
  conversation. While the agent thinks, the device is told what it's doing
  in a few words ("checking notes", "searching the web"), only when that
  changes. This needs Stratus 0.15.5 or later and firmware that shows it.
- **Alerts.** An agent's `message.send` or a schedule's report addressed to
  the pager arrives as an alert, queued while the device is away.
- **Approvals.** A call an agent needs approved shows on the device, if the
  device is one of that agent's approvers. Approve or deny with a button.
- **Avatars.** Each agent's image is converted to 1-bit art for the screen.

[PROTOCOL.md](./PROTOCOL.md) is the contract with the device firmware.

## Set up

1. Install the plugin where the daemon can load it:

   ```sh
   npm install -g @stratusagent/plugin-pager
   ```

2. For local speech (the default), install whisper.cpp and download a
   model. `base.en` is a good start:

   ```sh
   brew install whisper-cpp
   mkdir -p ~/models && curl -L -o ~/models/ggml-base.en.bin \
     https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin
   ```

   Text-to-speech uses macOS `say`, so `local` speech needs a Mac. Elsewhere,
   use `openai` (below).

3. Make a token for each device:

   ```sh
   pager-setup token pager-1
   ```

   It prints the token once, to flash into the device, and the config entry
   that holds only the token's SHA-256. Nothing stores the token itself.

4. Add the plugin to `~/.stratus/config.json` and restart the daemon:

   ```jsonc
   {
     "plugins": {
       "@stratusagent/plugin-pager": {
         "enabled": true,
         "listen": { "host": "0.0.0.0", "port": 8787 },
         "devices": {
           "pager-1": {
             "tokenSha256": "<from pager-setup token>",
             "agents": ["blair", "scout"],   // what it may talk to, in the order it cycles them
             "defaultAgent": "blair",
             "owner": "Dylan"                // who carries it: the agent is told who it's talking to
           }
         },
         "principals": ["pager-1"],          // your devices: their turns carry the user label
         "approvers": ["pager-1"],           // who may answer approvals, for every agent
         "speech": {
           "stt": { "provider": "local", "model": "~/models/ggml-base.en.bin" },
           "tts": { "provider": "local" }
         },
         "agents": {
           "blair": {
             "epaperAvatar": "https://example.com/blair-epaper.png",
             "voice": "Samantha"
           },
           "scout": { "avatar": "/Users/you/avatars/scout.png" }
         }
       }
     }
   }
   ```

   The devices bind the channel: an agent a device lists is on the pager,
   with or without an `agents` entry. The daemon log says
   `pager: listening on ws://0.0.0.0:8787/v1/device` once it is up.

5. Point the device at `ws://<this Mac's LAN address>:8787/v1/device` with
   its id and token. To reach it from another network, see
   [Away from your network](#away-from-your-network).

### Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `listen.host`, `listen.port` | `0.0.0.0`, `8787` | Where devices connect. Use the Mac's LAN address to listen on one network only. |
| `listen.trustProxy` | `false` | `true` when a TLS proxy on this Mac, such as Tailscale Funnel, forwards devices to the plugin. The failure lockout then counts the client address the proxy puts in `X-Forwarded-For` instead of the proxy's own loopback address. Leave it off otherwise. |
| `devices.<id>.tokenSha256` | required | SHA-256 (hex) of the device's token. |
| `devices.<id>.agents` | required | The agents the device may talk to, in cycling order. |
| `devices.<id>.defaultAgent` | the first agent | Selected until the person picks another. |
| `devices.<id>.owner` | none | The name of the person who carries a principal device. The agent is told it's talking with them, so it can use what they told it elsewhere. Ignored for a device that isn't a principal. |
| `devices.<id>.greetOnWake` | true | When the pager is switched on, its agent greets the owner in one short sentence. `false` turns that off for this device. |
| `principals` | none | Devices whose turns carry the `user` label. Others are `unknown`. |
| `admit` | `principals` | `principals`: only those devices may start a turn. `anyone`: any configured device may, labelled `unknown`. |
| `approvers` | none | Devices that may answer approvals for every agent. `agents.<id>.approvers` replaces it for one agent. |
| `speech.stt.provider` | `local` | `local` (whisper.cpp), `openai` or `fake`. |
| `speech.stt.model` | required for `local` | Path to the whisper.cpp model. `speech.stt.binary` overrides `whisper-cli`; `speech.stt.language` defaults to `en`. |
| `speech.tts.provider` | `local` | `local` (macOS `say`), `elevenlabs`, `openai` or `fake`. |
| `speech.tts.fallback` | `local` on a Mac | For `elevenlabs`: speak a failed turn with `say` (`local`) or not at all (`none`). |
| `speech.speaker` | `highPassHz 250, compress true` | Shaping for the pager's small speaker. |
| `speech.*.timeoutMs` | 60 000 | How long one transcription or speech call may take. |
| `alerts.queueLimit` | 50 | Unacknowledged alerts kept per device; the oldest go first. |
| `handOffAfterSeconds` | 15 | A turn still running after this long frees the device, and its answer comes as an alert. 0 never does. |
| `timeZone` | the host's | The IANA time zone a wake greeting tells the time in, like `America/New_York`. Set it on a cloud host, which runs on UTC. |
| `agents.<id>.epaperAvatar` | none | 1-bit art drawn for e-paper, ideally 200×200. URL or absolute path. |
| `agents.<id>.avatar` | none | Any image, converted for e-paper. Used when there is no `epaperAvatar`. |
| `agents.<id>.avatarTuning` | `black 50, gamma 0.8, focus [0.5, 0.4], zoom 1, smallZoom 1.8, background black` | See Avatars in PROTOCOL.md. `background: "white"` puts a cut-out (a PNG with a transparent background) on a white page instead of solid ink. |
| `agents.<id>.voice` | the soul's | A voice of `speech.tts.provider`: a `say` voice (`say -v '?'` lists them), an ElevenLabs voice id or an OpenAI voice. Overrides the soul's `voice:` block; prefer the soul (see Voices). |
| `agents.<id>.fallbackVoice` | the soul's `fallback` | The `say` voice for a turn ElevenLabs couldn't speak. |

### Voices

An agent sounds the same on every device when its voice is in its soul
(core with soul voices):

```markdown
voice:
  provider: elevenlabs
  id: <voice id>
  fallback: Samantha
```

The soul picks the provider too, so one pager can carry an ElevenLabs agent
and a `say` agent. `speech.tts` stays the host's setting, for agents
without a soul voice. An `agents.<id>.voice` in this block still wins over
the soul while you move voices over; take it out once the soul has one.
Speech is [`@stratusagent/speech`](../speech), shared with other voice
plugins.

### ElevenLabs voices

Give the agent's soul a `voice:` block with `provider: elevenlabs` and an
ElevenLabs voice id (or set `speech.tts.provider` to `elevenlabs` and give the
agent that id as its `voice` here). The key can come from either of two places:

- **The stored credential `elevenlabs.apiKey`**, which an agent can ask you
  for with a form in chat (`credential.request`). Store it shared, then list
  it under `credentials:` in the soul of every agent on the pager; the
  plugin resolves it for the agent that's speaking, so an agent whose soul
  doesn't list it gets no ElevenLabs voice.
- **A pager channel secret**, stored once under any pager agent and used for
  every agent: `stratus channel set pager --agent blair elevenlabsKey`. It
  replaces everything stored for that agent on the pager, so name every
  secret it has in one run (`elevenlabsKey openaiKey`). A channel secret
  wins over the credential.

Speech streams to the pager as it's made. If ElevenLabs fails before any
audio (network, quota, a bad voice id), that turn is spoken with macOS `say`
and the daemon log says why; the soul's `fallback` (or `agents.<id>.fallbackVoice`) picks the `say`
voice. The soul's `model` (or `speech.tts.model`) overrides `eleven_flash_v2_5`, and
`"fallback": "none"` turns the fallback off.

### Local voices

An agent without a `voice` speaks with an installed `say` voice the plugin
picks: Premium first, then Enhanced, then standard, a different one per
agent while they last. Within each of those, your exact locale comes first,
then other accents of the same language, so a standard British voice wins
over a robotic Eloquence American one. The daemon log names each pick. For better voices,
add Premium ones in System Settings > Accessibility > Spoken Content >
System voice > Manage Voices, then restart.

Speech from every provider goes through a 250 Hz high-pass filter and light
compression for the pager's small speaker. `speech.speaker` tunes it:
`{ "highPassHz": 250, "compress": true }`.

### OpenAI speech

Set a provider to `openai` and store a key for each agent on the pager. The
key is the channel's own, like a bot token, never readable by the agent:

```sh
stratus channel set pager --agent blair openaiKey
```

`speech.stt.model` and `speech.tts.model` override `gpt-4o-mini-transcribe`
and `gpt-4o-mini-tts`; `speech.*.baseUrl` points at another compatible
endpoint.

## Away from your network

The plugin speaks plain `ws://` only. For a pager that isn't on your LAN,
run a TLS proxy on the same Mac and give the device a `wss://` address. The
device fills in port 443 and `/v1/device`, checks the certificate against
the hostname, and sends its id and token the same way, so the proxy needs a
publicly trusted certificate.

With [Tailscale Funnel](https://tailscale.com/kb/1223/funnel), on a Mac
already in your tailnet:

1. Have the plugin listen on loopback (`listen.host` `0.0.0.0` or
   `127.0.0.1`, not only the LAN address) and trust the proxy's forwarded
   address, then restart the daemon:

   ```jsonc
   "listen": { "host": "0.0.0.0", "port": 8787, "trustProxy": true }
   ```

   The log's `pager: listening on` line ends with `taking the client
   address from a proxy on this machine (listen.trustProxy)`.

2. Put Funnel in front of it:

   ```sh
   tailscale funnel --bg 8787
   ```

   That serves `https://<machine>.<tailnet>.ts.net` from
   `http://127.0.0.1:8787`. The first time, Tailscale asks a tailnet admin
   to approve Funnel, which turns on HTTPS certificates and adds the
   `funnel` attribute to the tailnet policy. `tailscale funnel status` shows
   what is served, and `tailscale funnel --https=443 off` stops it. Use this
   HTTP proxy form, not `--tcp` or `--tls-terminated-tcp`: those pass the
   bytes through with no `X-Forwarded-For`, so every failure would count
   against one address again.

3. Set the device's address to `wss://<machine>.<tailnet>.ts.net`. It then
   connects the same way from any network, your own included.

**How this differs from a device that runs Tailscale.** A phone or tablet
can join the tailnet itself and use the Mac's `100.x` address with plain
`ws://`, and nothing is reachable from the internet. The pager has no
Tailscale client, so Funnel puts the plugin on a public address that anyone
can reach. What protects it then: the device token (32 random bytes,
checked before any WebSocket exists, 401 otherwise), the lockout of an
address after 10 failures in a minute, and a 404 for every path but
`/v1/device`. With `trustProxy`, the lockout is per client, so someone
sending bad tokens locks out only themselves, not your pager. Two clients
behind the same carrier address still share a count.

**Turn on `trustProxy` only behind a proxy on this Mac.** The header is read
only on connections from loopback, so a device on the LAN can't claim
another address, but any program running on the Mac can.

## Alerts from an agent

A pager address is the device id:

```json
{ "destination": { "channel": "pager", "to": "pager-1" }, "text": "Your 10am moved to 11." }
```

The send is refused at once if the device doesn't exist or doesn't carry the
agent. Alerts are kept on disk until the device acknowledges them.

## Tune an avatar without a device

```sh
pager-setup avatar ~/avatars/scout.png --size 40 --focus 0.47,0.37 --zoom 1.8 --out preview.png
pager-setup avatar ~/avatars/blair-epaper.png --epaper --size 200 --out preview.png
```

The preview is what the device will draw, scaled up, as ink on grey paper.

For a white background, cut the subject out first (on a Mac, Finder's
Quick Actions > Remove Background), then preview with `--background white`.

## Try it without a device

`pager-sim` is a device in a terminal. It speaks protocol v1 to the real
plugin, prints every frame, and saves the reply's speech as a WAV:

```sh
PAGER_TOKEN=<token> pager-sim --device pager-1 --wav question.wav
```

The WAV must be 16 kHz, mono, 16-bit (`afconvert -f WAVE -d LEI16@16000 -c 1 in.m4a question.wav`
on a Mac). At its prompt, `talk <file.wav> [agentId]` sends another turn,
`select <agentId>` switches agents, and `a` or `d` answers the newest
approval. `--answer approve` answers every approval, and `--exit-after-turn`
exits after one turn, for scripts.

## Security and privacy

- **Plain `ws://` on a network you trust.** The token and the audio cross the
  network unencrypted, so anyone who can watch that Wi-Fi can read them. Bind
  `listen.host` to the LAN address, not a public one, and don't open the
  port beyond your network. For more than a LAN, use `wss://` through a TLS
  proxy on the same Mac: see [Away from your network](#away-from-your-network).
- A device proves itself before a WebSocket exists. Wrong tokens get 401,
  and an address that keeps failing is refused for a minute.
- Audio and transcripts are never logged and audio is never kept. The
  transcript becomes the turn's message in the agent's session, like any
  channel message. Temporary speech files are deleted when each call ends.
- A pager approval is always allow once. It is recorded as the person's own
  decision for the call only when every argument fit on the screen
  unchanged, which is rare.

## Limits in v1

- Push-to-talk only, and one turn at a time per device: a new press takes
  over from the last turn instead of queueing. The whole utterance is
  transcribed at once; only ElevenLabs speech streams out as it is made.
- Replies are cut to about a minute of speech.
- Alerts are always `normal` priority: nothing lets an agent mark one
  urgent yet.
- No images or files either way.
