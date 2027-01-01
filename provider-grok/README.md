# @stratusagent/provider-grok

Runs an agent on Grok, with an xAI API key. It registers a provider named
`grok`, and a soul selects it the way it selects a built-in:

```markdown
---
id: blair
provider: grok
model: grok-4.7
credentials: [grok.apiKey]
---
```

It bills the API key, per token. It doesn't use an X Subscription.

**Status:** tested against a fake server built from xAI's documentation, and
not yet against the real API.

## Install and enable

```bash
npm install -g @stratusagent/provider-grok
```

```jsonc
// ~/.stratus/config.json (a trusted config only)
{
  "plugins": {
    "@stratusagent/provider-grok": { "enabled": true }
  }
}
```

Create a key in the [Grok Console](https://console.x.ai), store it as a
**named credential**, and list it in each soul's `credentials:`:

```bash
stratus credential set grok.apiKey                # shared by every agent that lists it
stratus credential set grok.apiKey --agent blair  # blair's own account
```

The key is resolved for the calling agent on every request, so a rotated key
takes effect on the next one, and an agent whose soul doesn't list it can't
use it. `XAI_API_KEY` in the environment is never read.

## Settings

| Key | What it sets |
| --- | --- |
| `model` | The model when a soul names none. Default `grok-4.7` |
| `baseUrl` | The endpoint, for one of xAI's regional ones. Default `https://api.grok.com/v1`. A blank value is refused at load, never read as the default |
| `requestTimeoutMs` | Upper bound on one request. Default fifteen minutes; `0` disables |

The config block takes no key. The loader refuses one written there.

It works as a fallback too: `fallbackProvider: grok` with a `fallbackModel`.
Diagnostics show it as `plugin:grok`.

## Why not `provider: openai` with xAI's URL

That works in principle, but the built-in `openai` provider speaks Chat
Completions, which xAI has
[deprecated](https://docs.grok.com/developers/model-capabilities/legacy/chat-completions)
in favor of its Responses API. This plugin uses the Responses API.

## Limits

- **Grok's reasoning isn't carried from one step to the next.** xAI returns it
  encrypted and says results can get worse when it isn't sent back. Stratus's
  Responses adapter keeps only the text and the tool calls.
- **A 429 or 503 fails the request** (or moves to the fallback model) without a
  retry.
- **A soul's `effort:` isn't sent.** The model's own default applies, which is
  high on Grok 4.7.
- xAI's server-side tools (web search, X search, code execution) aren't used.
  The agent has its own tools, behind its own allowlist and approvals.
- Requests are sent with `store: false`, so xAI isn't asked to keep the
  conversation.
