# @stratusagent/plugin-openai-ask

`openai.ask`: an agent asks an OpenAI model a question and gets the text
answer back. By default that's GPT-6.3 Astra (`gpt-6.3-astra`). The agent
can send up to 10 images from its workspace with the question, so an agent
that renders a layout can ask for a critique of the picture.

The agent keeps its own model for the conversation. This is a tool it calls
for one job at a time, such as a second opinion on a design or a piece of
code. The model it asks sees only what the call sends: the prompt and the
images, never the conversation, the agent's memory or its other files.

## Give the agent an OpenAI key

The plugin uses the calling agent's stored `openai.apiKey`, never an
environment variable and never another agent's key:

```sh
stratus credential set openai.apiKey --agent ava
```

Every call is billed to that key's OpenAI account. GPT-6.3 Astra is a
reasoning model at $8 per million input tokens and $40 per million output
tokens, so give the key a spend limit in the OpenAI dashboard. The key is
only ever sent to `https://api.openai.com/v1/responses`, which is why the
address isn't a setting.

## Enable it

```jsonc
// ~/.stratus/config.json
{
  "plugins": {
    "@stratusagent/plugin-openai-ask": { "enabled": true }
  }
}
```

```markdown
---
id: ava
tools: [openai.ask]
credentials: [openai.apiKey]
---
```

## Settings

All optional. An agent's own entry under `agents` replaces the shared value:

```jsonc
"@stratusagent/plugin-openai-ask": {
  "enabled": true,
  "model": "gpt-6.3-astra",
  "reasoningEffort": "high",
  "maxOutputTokens": 16000,
  "maxCallsPerDay": 50,
  "timeoutSeconds": 300,
  "agents": { "ava": { "reasoningEffort": "medium" } }
}
```

| Setting | Default | What it does |
| --- | --- | --- |
| `model` | `gpt-6.3-astra` | Any model the account can use through the Responses API. |
| `reasoningEffort` | the model's own | `low`, `medium`, `high`, `xhigh` or `max`. Higher thinks longer and costs more. |
| `maxOutputTokens` | no cap | The most the model may write, thinking included, 16 or more. A low cap can leave no room for the answer. |
| `maxCallsPerDay` | `50` | Calls per agent per UTC day. `0` turns the tool off for that agent. |
| `timeoutSeconds` | `300` | How long one call waits for OpenAI, 10 to 1800. |

The agent picks only the prompt and the images. The model, the effort and
the caps are yours, so the cost of a call doesn't depend on what the agent
asks for.

The daily count is kept in the daemon's memory, like `web.search`'s, so a
restart starts it over. It's there to stop a runaway loop. The spend limit on
the key is what caps the money.

## The call

```json
{ "prompt": "This is the landing page hero I rendered. What would you change about the hierarchy and spacing?", "images": ["renders/hero.png"] }
```

`images` are paths in the agent's workspace, absolute or relative to it.
What comes back:

```json
{
  "text": "The headline and the subhead are fighting for attention…",
  "model": "gpt-6.3-astra",
  "images": 1,
  "usage": { "inputTokens": 1830, "outputTokens": 912, "reasoningTokens": 640 }
}
```

When the answer was cut short, `incomplete` says why (for example
`max_output_tokens`) and `text` is what the model wrote before it stopped.

## What it does and doesn't do

- Images must be inside the agent's workspace. A path outside it, or a
  symlink that leads out of it, is refused before anything is sent. So is a
  path Stratus protects from every agent, even inside the workspace, and a
  hard link to a protected file, the same rule `fs.read` and `video.read`
  follow.
- Only PNG, JPEG, WebP and GIF images are sent, up to 10 MB each, decided by
  the file's bytes, not its name. Anything else is refused.
- Each image is read and checked before the request, so a bad path fails the
  call without spending anything.
- Errors say what to do: a key OpenAI refuses names `openai.apiKey`, a rate
  limit says how long OpenAI asks to wait, an empty account says retrying
  won't help, and a model the account can't use names the `model` setting.
  The key never appears in an error. Nothing is retried automatically.
- Requests are sent with `store: false`, so OpenAI doesn't keep the response
  for later calls to build on. OpenAI's own abuse monitoring still applies.
- Each request carries a `safety_identifier`: a SHA-256 hash of the agent's
  id, so OpenAI can tell one agent's requests from another's without being
  told who it is.
- The daemon log records that a call was made, for which agent, with which
  model, how many images and how many tokens. Never the prompt or the answer.
- Cancelling the turn stops the request.

## Limits

- One question, one answer. It doesn't keep a conversation with the other
  model across calls; each call starts fresh.
- Text out only. It doesn't use OpenAI's built-in tools (web search, code
  interpreter, image generation).
- Animated GIFs are sent as they are, and OpenAI refuses them with its own
  message.
