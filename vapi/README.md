# @stratusagent/plugin-vapi

A phone line to a Stratus agent, through [Vapi](https://vapi.ai). Vapi runs
the number, speech-to-text, turn-taking and text-to-speech. With a
[custom LLM](https://docs.vapi.ai/customization/custom-llm/using-your-server),
every caller turn comes to this plugin, so the agent answers with its own
soul, memory and tools.

> **Status: in progress.** Calls are checked and the agent talks on them.
> The summary after a call is still to come, and none of this has been tried
> on a real Vapi number yet.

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
  channel with `message.send`).
- The reply streams back as it's written, a sentence at a time. Markdown
  that slips through is read as plain words: a link by its text, an address
  as "a link", and a code block is left out with a short note.
- After `fillerAfterSeconds` with nothing said, the caller hears "One
  moment." After `handOffAfterSeconds` without a word from the agent, the
  caller hears that it's still working, and the turn goes on. What it says
  after that is spoken through the call's control URL when it ends. The
  result of a background task the agent started on the call reaches the
  call the same way.
- Talking over the reply doesn't stop the turn. The rest of that reply stays
  in the session, unsaid. Saying only "stop" stops the call's running turn
  and its background tasks.
- Nothing can be approved on a call. A tool that needs approval is denied at
  once.
- A request Vapi sends again never runs a second turn.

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
          "maxDurationSeconds": 3600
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
| `agents.<id>.allowFrom` | required | E.164 numbers that may call |
| `agents.<id>.passcode` | `false` | Ask for the stored keypad code before anything reaches the agent |
| `agents.<id>.firstMessage` | none | The greeting. With a passcode, it's said once the code is right |
| `agents.<id>.voice`, `transcriber` | Vapi's | Passed to Vapi as given |
| `agents.<id>.maxDurationSeconds` | `3600` | Vapi ends the call after this |
| `agents.<id>.timeoutSeconds` | `20` | How long Vapi waits for the first words of an answer |
| `agents.<id>.fillerAfterSeconds` | `3` | Silence before the caller hears "One moment." `0` for never |
| `agents.<id>.handOffAfterSeconds` | `12` | Silence before the turn goes on without the caller waiting. Less than `timeoutSeconds` |
| `agents.<id>.vapiLogs` | `false` | Keep Vapi's call logs and transcript. Off by default: the agent's session is the record |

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
