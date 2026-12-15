# @stratusagent/plugin-video

`video.read`: an agent looks at a video. It's shown up to 12 frames, taken
at the first and last moment and where the scene changes, each with its
timestamp, so it can say what happens in a screen recording and when.

Frames only: the agent doesn't hear the audio, and the result says so when
a video has sound.

## Install ffmpeg first

The plugin runs `ffmpeg` and `ffprobe` on the host that runs Stratus. They
aren't bundled.

```sh
brew install ffmpeg              # macOS
sudo apt-get install ffmpeg      # Debian or Ubuntu
```

A daemon started by launchd or systemd may not have Homebrew's directory on
its `PATH`. If `video.read` says it can't find ffmpeg, point it at the
binaries (`which ffmpeg ffprobe` shows where they are):

```jsonc
"@stratusagent/plugin-video": {
  "enabled": true,
  "ffmpegPath": "/opt/homebrew/bin/ffmpeg",
  "ffprobePath": "/opt/homebrew/bin/ffprobe"
}
```

## Enable it

```jsonc
// ~/.stratus/config.json
{
  "plugins": {
    "@stratusagent/plugin-video": { "enabled": true }
  }
}
```

```markdown
---
id: blair
tools: [video.read, fs.read]
---
```

## Which files it reads

By default, files in the agent's own workspace. A Stratus that saves Slack
videos (newer than 0.15.5) puts one someone tags the agent with there, under
`attachments/slack/`, and tells the agent the path, so it can pass that path
straight to `video.read`.

To let it read somewhere else, set `roots`, the same way as tool-fs's.
`roots` replaces the workspace, so include the workspace if you still want
it. An agent's own entry replaces the shared one:

```jsonc
"@stratusagent/plugin-video": {
  "enabled": true,
  "roots": ["~/Movies/Screen Recordings"],
  "agents": { "blair": { "roots": ["~/.stratus/agents/blair/workspace", "~/Desktop"] } }
}
```

The same rules as `fs.read` apply: a path (or a symlink) that leads outside
the roots is refused, and so is anything Stratus keeps from every agent.

## What it reads, and how

- MP4, M4V, QuickTime (`.mov`), WebM and Matroska (`.mkv`). The plugin
  checks the file's first bytes, whatever it's called, and tells ffmpeg
  which of the two formats to use. Anything else is refused, so a file
  posing as a video (a playlist, say) can't send ffmpeg to other files or
  addresses.
- The plugin opens the file itself after checking it, and ffmpeg reads that
  open file. A file swapped for a link after the check isn't followed.
- Scene changes are found by looking at 5 frames a second, scaled down.
  Frames are then taken at the start, the end and the strongest changes,
  and the rest of the 12 fill the longest stretches without one. A frame is
  at most 1024 px on its longer side (never enlarged), as JPEG.
- One call has 2 minutes by default (`timeoutSeconds`, 5 to 1800).
  Cancelling the turn stops ffmpeg.

## The call

```json
{ "path": "attachments/slack/screen-recording.mp4", "from": 30, "to": 45 }
```

`from` and `to` (seconds, both optional) look closer at one stretch: the
12 frames are spread over that stretch only.

What comes back, with the frames attached as images in the same order:

```json
{
  "path": "attachments/slack/screen-recording.mp4",
  "length": "1:12.4",
  "size": "2940×1912",
  "frames": [{ "at": "0:00.0", "seconds": 0 }, { "at": "0:04.6", "seconds": 4.6 }],
  "sceneChanges": 19,
  "sceneChangesNotShown": 9,
  "hint": "Pass from/to to look closer at a stretch.",
  "audio": "This video has sound, which video.read cannot hear."
}
```

`notShown` lists a frame that couldn't be shown and why, such as more image
data in one call than the host takes (20 MB).

## Cost

Each frame is an image the model reads. As a rough guide (not measured),
12 frames at 1024 px are around 10,000 input tokens.

## Trust

The frames are marked as content from outside, like a web page: a
recording shows whatever was on the screen. Reading one doesn't let the
video's text act with the agent's own authority.
