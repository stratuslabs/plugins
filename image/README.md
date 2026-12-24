# @stratusagent/plugin-image

`image.generate`: an agent makes a picture from a text description with
OpenAI's Image API. The picture is saved in the agent's workspace under
`images/`, the agent gets its path back to send with a channel's file tool
(`imessage.send_file`, say), and it's shown the picture so it can check it
before sending.

## Give the agent an OpenAI key

The plugin uses the calling agent's stored `openai.apiKey`, never an
environment variable and never another agent's key:

```sh
stratus credential set openai.apiKey --agent momo
```

Every image is billed to that key's OpenAI account, so give the key a spend
limit in the OpenAI dashboard. OpenAI may ask the account to complete
[API Organization Verification](https://help.openai.com/en/articles/10910291-api-organization-verification)
before its GPT Image models work. Until then a call fails with OpenAI's own
message saying so.

## Enable it

```jsonc
// ~/.stratus/config.json
{
  "plugins": {
    "@stratusagent/plugin-image": { "enabled": true }
  }
}
```

```markdown
---
id: momo
tools: [image.generate, imessage.send_file]
credentials: [openai.apiKey]
---
```

## Settings

All optional. An agent's own entry under `agents` replaces the shared value:

```jsonc
"@stratusagent/plugin-image": {
  "enabled": true,
  "model": "gpt-image-2.6-flare",
  "quality": "medium",
  "format": "jpeg",
  "maxImagesPerDay": 20,
  "timeoutSeconds": 180,
  "agents": { "momo": { "quality": "high" } }
}
```

| Setting | Default | What it does |
| --- | --- | --- |
| `model` | `gpt-image-2.6-flare` | OpenAI's fast everyday image model. `gpt-image-2.6-sunburst` is its model for detailed work. |
| `quality` | `medium` | `low`, `medium`, `high`, `xhigh`, `max` or `auto`. Higher costs more and takes longer. |
| `format` | `jpeg` | `jpeg`, `png` or `webp`. JPEG is the smallest and quickest. |
| `maxImagesPerDay` | `20` | Calls per agent per UTC day. `0` turns the tool off for that agent. |
| `timeoutSeconds` | `180` | How long one call waits for OpenAI, 10 to 600. |

The agent picks only the description and the shape. Model, quality and
format are yours, so the cost of a call doesn't depend on what the agent
asks for.

The daily count is kept in the daemon's memory, like `web.search`'s, so a
restart starts it over. It's there to stop a runaway loop. The spend limit on
the key is what caps the money.

## The call

```json
{ "prompt": "A cozy reading nook with a round window, warm afternoon light, watercolor", "size": "landscape" }
```

`size` is `square` (1024×1024, the default), `landscape` (1536×1024) or
`portrait` (1024×1536). One call makes one image. What comes back:

```json
{
  "path": "images/image-20261215-081200-3f9a1c.jpg",
  "absolutePath": "/Users/you/.stratus/agents/momo/workspace/images/image-20261215-081200-3f9a1c.jpg",
  "bytes": 214733,
  "size": "1536x1024",
  "model": "gpt-image-2.6-flare",
  "shown": true
}
```

`shown` is false, with `notShown` saying why, when the host couldn't hand the
picture to the model. The file is saved either way.

## What it does and doesn't do

- A new file every time, named by the time and a random part. It never
  replaces a file, and an `images/` that is a symlink out of the workspace
  is refused rather than written through.
- The file's extension comes from the bytes OpenAI sent (JPEG, PNG or WebP).
  Anything else is refused and nothing is saved.
- A prompt OpenAI's safety system blocks fails with a message saying to
  change the prompt. Other OpenAI errors pass OpenAI's own message on.
  Nothing is retried automatically.
- Each request carries a `safety_identifier`: a SHA-256 hash of the agent's
  id, so OpenAI can tell one agent's requests from another's without being
  told who it is.
- The daemon log records that an image was made, for which agent, with which
  model and size, and how big. Never the prompt.
- Cancelling the turn stops the request.

## Limits

- No edits, no reference images and no transparent backgrounds yet. It
  generates from text only.
- Plugins can't write to Stratus's write ledger, so a file this makes isn't
  marked with the conversation's trust label. A later `fs.read` of it is
  treated as the agent's own file.
