# Stratus plugins

Optional packages for a [Stratus agent](https://github.com/stratuslabs/agent).
Each one adds tools, a channel, an executor, or a command without making the
agent's core any bigger.

## Plugins

| Package | What it adds | Notes |
| --- | --- | --- |
| [`plugin-spawn`](./spawn) | `agent.spawn`: run several tasks at once in short-lived sub-agents, each with only the tools you hand it | Each sub-agent's calls are judged again |
| [`plugin-fleet`](./fleet) | `fleet.agents`, `fleet.sessions`, `fleet.schedules`, `fleet.approvals`: read-only fleet metadata for an agent that reports what needs a person | Needs `PluginContext.fleet` (agent#412). No messages, prompts or approval inputs |
| [`plugin-peer`](./peer) | `peer.delegate`: hand a task to an agent on another Stratus daemon and get its answer | Signed HTTP, a secret per pair of agents, and one hop budget (`maxDepth`, default 3) shared by every daemon in a chain |
| [`plugin-a2ui`](./a2ui) | `ui.render`, `ui.catalog`: an agent shows a native screen as A2UI v1.0, validated against your catalogs | Comes with the `a2ui-screens` skill |
| [`plugin-json-render`](./json-render) | `chat.card`: an agent posts a native Slack card (fields, a table, charts, link buttons) from a json-render spec, checked before it goes out | Comes with the `json-render-cards` skill. Needs a daemon with tool posts (agent#626) |
| [`plugin-discord`](./discord) | A `discord` channel: each agent answers as its own Discord bot in DMs and the guild channels you allowlist, and asks for approvals with buttons only its approvers can press | One Discord application per agent, with Message Content Intent on. Its bot token is the channel's secret (`stratus channel set discord`). Needs Stratus 0.14 or later |
| [`plugin-vapi`](./vapi) | A `vapi` channel: a phone line to an agent through [Vapi](https://vapi.ai). Numbers you allow call in, the agent answers with its own soul, memory and tools, and with `summaryTo` it posts a summary of the call where you say. The agent can hang up with `call.hangup` | Early: used on real calls through a Cloudflare Tunnel. Needs a Vapi account, a number per agent, and a public HTTPS address for its loopback listener (its README has a Cloudflare Tunnel setup) |
| [`plugin-photon`](./photon) | A `photon` channel: text an agent over iMessage on a line [Photon](https://photon.codes) hosts, with approvals by text and files both ways | Needs a Photon 2.0 project (`pho_prj_…`) and its API key. Replaces `plugin-imessage-photon`, whose 0.2 reads Photon 1.0 projects |
| [`plugin-pager`](./pager) | A `pager` channel: a handheld device on your network talks to agents by push-to-talk, shows their replies and alerts, and answers approvals | Experimental. Device protocol in [PROTOCOL.md](./pager/PROTOCOL.md); local speech needs a Mac |
| [`speech`](./speech) | A library, not a plugin: the speech voice plugins share (whisper.cpp, macOS `say`, OpenAI, streamed ElevenLabs, 16 kHz PCM), with each agent's voice from its soul's `voice:` block | Published as `@stratusagent/speech`. The soul `voice:` block needs core with soul voices |
| [`plugin-video`](./video) | `video.read`: an agent looks at a video file (MP4, MOV, WebM, MKV) as up to 12 frames taken where the scene changes, each with its timestamp | Needs ffmpeg on the host. Reads the agent's workspace by default, where Slack saves videos. Frames only, no audio |
| [`plugin-sandbox`](./sandbox) | A `sandbox` executor: every agent command runs under `sandbox-exec` and can write only the agent's workspace | macOS. Turn it on with `"executor": "sandbox"` |
| [`plugin-backup`](./backup) | `stratus-backup`: a nightly, model-free copy of a Stratus home in a private git repo, with age encryption you choose per kind of file | A command, not an agent tool |
| [`plugin-dreams`](./dreams) | Overnight experiment dreams: in a nightly window, run [overnight-experimenter](https://github.com/dylanfeltus/overnight-experimenter) at most once per experiment, and `dreams.report` in the morning | macOS. Runs host code under `sandbox-exec`; read its README first |
| [`provider-openai`](./provider-openai) | `openai-compatible`: any OpenAI-compatible chat-completions endpoint as a provider a soul selects, with the key resolved per agent | Moved here from the agent repository; keeps its name |
| [`provider-grok`](./provider-grok) | `grok`: Grok as a provider a soul selects, on an xAI API key resolved per agent, through xAI's Responses API | Needs an xAI API key as `grok.apiKey`. Published as `@stratusagent/provider-grok`. Not yet run against the real API |
| [`memory-sqlite`](./memory-sqlite) | A memory store named `sqlite`: every agent's memory in one owner-only SQLite file, selected with `"memoryStore": "sqlite"` | Moved here from the agent repository; keeps its name |
| [`memory-upkeep`](./memory-upkeep) | Decides when an agent's memory passes run: a save pass once a conversation goes quiet or its floor rises, and a nightly tidy | Needs `PluginContext.memoryPasses` (core 0.14.3). Core runs the passes; this never sees a message or a fact |
| [`plugin-brave-search`](./brave-search) | `web.search` through the Brave Search API, behind the shared search contract | Needs a Brave Search API key as `search.apiKey`. Another backend can replace it with no soul edit |
| [`plugin-openai-ask`](./openai-ask) | `openai.ask`: an agent asks an OpenAI model (GPT-6.3 Astra by default) for text, optionally about images in its workspace, and keeps its own model for the conversation | Needs an OpenAI API key per agent as `openai.apiKey`. Billed per call; has a daily call limit |

Each is released to npm as `@stratusagent/plugin-<name>` from the directory
of the same name, on its own version (see [Releasing a plugin](#releasing-a-plugin)).
Most haven't had their first release yet, so check
`npm view @stratusagent/plugin-<name>` before you install one.
A package that moved here from the agent repository keeps its npm name, so
`provider-openai` is still `@stratusagent/provider-openai` and `memory-sqlite`
is still `@stratusagent/memory-sqlite`.
Each directory's README covers setup and configuration.

[`index`](./index) isn't a plugin. It's the curated list `stratus setup`
offers under Plugins → More plugins, published as `@stratusagent/plugin-index`.
To list a plugin there, add it to that package's `stratusPluginIndex`.

[`dashboard`](./dashboard) isn't a plugin either. It's the web dashboard that
`@stratusagent/control-api` serves when it's installed, and `stratus dashboard`
opens. It moved here from the agent repository and is still
`@stratusagent/dashboard`.

## Installing one grants nothing

There are two gates, and both are yours. First, a config you trust enables the
plugin:

```jsonc
// ~/.stratus/config.json
{
  "plugins": {
    "@stratusagent/plugin-spawn": { "enabled": true }
  }
}
```

Then an agent's soul lists the tools it may call:

```markdown
---
id: blair
tools: [agent.spawn]
---
```

A plugin runs inside the daemon, so only a config you chose can enable one:
`--config`, `STRATUS_CONFIG`, or `~/.stratus/config.json`. A project's own
`stratus.config.json` ships with whatever repository you clone, so its
`plugins` block is ignored. Run `stratus plugins` to see where that chain stops
on your machine.

## Third-party plugins

None listed yet. Built one? Open a pull request that adds it to a table
here, with its npm name and what it adds. The table above is only for
packages released from this repository.

## Building one

The contract (the manifest, what `setup()` can register, and the extension
points) is in
[`docs/architecture/plugins.md`](https://github.com/stratuslabs/agent/blob/main/docs/architecture/plugins.md),
and the trust model is in
[`docs/concepts/plugins.md`](https://github.com/stratuslabs/agent/blob/main/docs/concepts/plugins.md).
Two things to know before you start:

- **The manifest is read without importing your package.** Your tools and
  their risk go in `package.json`, so a misconfigured plugin is refused when it
  loads, not halfway through someone's turn.
- **Only first-party packages can mark a tool `safe`.** Everything else
  registers as `gated` or higher. An operator can change that with a
  `toolRisks` entry; a plugin can't.

Name a third-party plugin `stratus-plugin-<name>` or
`@scope/stratus-plugin-<name>`. If you build a `web.search` backend, implement
the shared contract in
[`packages/search`](https://github.com/stratuslabs/agent/tree/main/packages/search)
and read the key from the `search.apiKey` credential, so switching vendors
never changes a soul or a skill.

## Tested against agent main

Pull requests test each package against the core packages on npm. The
[Nightly workflow](.github/workflows/nightly.yml) also tests every package
against [agent main](https://github.com/stratuslabs/agent), so a change there
that breaks a plugin shows up before it's released. It builds and packs main,
runs each package's tests with main's packages in place of npm's, then packs
each plugin as npm would publish it and loads it by name through main's
loader. A plugin passes only if it loads whole and registers everything its
manifest declares. A failing scheduled run opens an issue here, and the next
passing one closes it.

A plugin whose config has required settings needs an entry in
[`.github/scripts/load-config.json`](.github/scripts/load-config.json), or
the loader refuses it. `{package}` in a value is the package's directory and
`{state}` is a scratch directory. To run the check locally against a checkout
of agent main:

```sh
# in the agent checkout, after pnpm install && pnpm build
pnpm -r --filter './packages/*' pack --pack-destination /tmp/agent-main-packs
# here
node .github/scripts/agent-main.mjs <dir> --packs /tmp/agent-main-packs --work /tmp/agent-main-work
```

## Releasing a plugin

Each package has its own version and is released on its own. A release is
staged on npm by CI and goes public only when a maintainer approves it.

1. Merge a pull request that bumps `version` in the package's `package.json`.
2. Tag that commit on main `<dir>/v<version>` and push the tag, for example
   `git tag peer/v0.2.0 <sha> && git push origin peer/v0.2.0`.
3. The [Release workflow](.github/workflows/release.yml) refuses a tag whose
   commit isn't on main, whose version isn't the one in `package.json`, or
   whose package isn't a public `@stratusagent/` one. Then it runs that
   package's tests on its runners and stages it with `npm stage publish`.
4. Approve the staged version on npmjs.com (the Staged Packages tab) or with
   `npm stage approve <id>`. npm asks for 2FA. Until then nothing is public.

CI holds no npm token. It stages through npm
[trusted publishing](https://docs.npmjs.com/trusted-publishers), which npm
sets up in an existing package's settings. npm also checks that the
package's `repository.url` is this repository, and the Release workflow
refuses a tag whose package says otherwise. Provenance is added by npm once
this repository is public; it isn't generated from a private one. Each
package needs this once:

- **A package that was never published** is staged by hand the first time:
  from a clean checkout of its tag, run
  `npx npm@11.19.1 stage publish --access public` (staging needs npm 11.15.0
  or later and Node 22.14.0 or later; Node 22 ships npm 10), then approve it.
  Staging a package npm has never seen also publishes a `0.0.0-stage`
  placeholder version.
- **Then, on npmjs.com**, open the package's Settings, Trusted publishing, and
  add GitHub Actions: organization `stratuslabs`, repository `plugins`,
  workflow `release.yml`, environment `release`, allowed action stage publish
  only. Then set the package to disallow publishing with tokens.
- **A package that moved here from the agent repository** is already on npm,
  so it skips the hand-staged first release. Its first tag here must be a
  version above the last one the agent repository published (`stratus update`
  only moves a plugin to a newer release, so a lower one would never reach an
  existing install), and its Trusted publishing settings need this
  repository's entry, as above.

## Built into the agent

Some capabilities ship with the agent itself rather than here: files, shell,
web fetch, browser, MCP servers, Slack, and the control API. Their packages
are in
[`stratuslabs/agent/packages`](https://github.com/stratuslabs/agent/tree/main/packages).

## License

Apache 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Each package ships its
own copy of both. The Release workflow refuses a package whose LICENSE differs
from this one, whose NOTICE doesn't start with this one, or that npm would pack
without either.
