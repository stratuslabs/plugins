// video.read: show the agent a video as a handful of frames, taken where the
// scene changes, each with its timestamp. ffmpeg does the decoding, which is
// why this is a plugin: core never depends on it.
//
// Which files: the same rules as fs.read, from this plugin's own `roots`
// (resolved per call for the calling agent), or the agent's workspace when
// none are set, which is where channels save what people send. Protected
// paths are refused whatever the roots say.

import { constants } from 'node:fs';
import path from 'node:path';

import { protectedPathGuard, resolvePluginAgentConfig } from '@stratusagent/plugins';
import { canonicalRoots, openContained, resolveWithinRoots } from '@stratusagent/tool-fs';

import { frameAt, probe, scan, SCAN_FPS } from './lib/ffmpeg.js';
import { formatTime, pickFrames } from './lib/pick.js';
import { SNIFF_BYTES, sniffContainer } from './lib/sniff.js';

export const VIDEO_READ_TOOL_NAME = 'video.read';
export const MAX_FRAMES = 12;
export const DEFAULT_TIMEOUT_SECONDS = 120;
const PLUGIN_NAME = '@stratusagent/plugin-video';

const READ_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

const settingsFor = (config, agentId, workspaces) => {
  const resolved = resolvePluginAgentConfig(config, agentId);
  const roots = Array.isArray(resolved.roots) ? resolved.roots.filter((root) => typeof root === 'string' && root) : [];
  if (roots.length === 0 && workspaces !== undefined) {
    roots.push(workspaces.forAgent(agentId));
  }
  const timeout = Number.isInteger(resolved.timeoutSeconds) && resolved.timeoutSeconds > 0
    ? resolved.timeoutSeconds
    : DEFAULT_TIMEOUT_SECONDS;
  return {
    roots,
    ffmpeg: typeof resolved.ffmpegPath === 'string' && resolved.ffmpegPath ? resolved.ffmpegPath : 'ffmpeg',
    ffprobe: typeof resolved.ffprobePath === 'string' && resolved.ffprobePath ? resolved.ffprobePath : 'ffprobe',
    timeoutMs: timeout * 1000,
  };
};

const seconds = (input, key) => {
  const value = input?.[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`video.read: "${key}" is a number of seconds from the start, 0 or more.`);
  }
  return value;
};

/** Run `use` with the checked file open, handed over as one descriptor, and always close it. */
const withOpen = async (resolved, use) => {
  const handle = await openContained(resolved, READ_FLAGS);
  try {
    return await use(handle);
  } finally {
    await handle.close();
  }
};

export const createVideoReadTool = (config = {}, { workspaces, protectedPaths } = {}) => ({
  name: VIDEO_READ_TOOL_NAME,
  activity: 'watching a video',
  description:
    'Look at a video file (MP4, MOV, M4V, WebM or MKV) inside this agent\'s roots: you are shown up to '
    + `${MAX_FRAMES} frames, taken at the first and last moment and where the scene changes, each with its timestamp. `
    + 'Pass from/to (seconds) to look closer at one stretch. Frames only: the audio is not heard.',
  risk: 'safe',
  readOnly: true,
  // A recording shows whatever was on the screen or in front of the camera,
  // written by whoever wrote it, so its frames are never the agent's own work.
  outputTrust: 'external',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'The video file: absolute, or relative to the first root (the agent\'s workspace by default).' },
      from: { type: 'number', description: 'Start of the stretch to look at, in seconds. Default: the start.' },
      to: { type: 'number', description: 'End of the stretch to look at, in seconds. Default: the end.' },
    },
    required: ['path'],
  },
  async execute(input, session, context) {
    const requested = typeof input?.path === 'string' ? input.path.trim() : '';
    if (!requested) {
      throw new Error('video.read needs "path": the video file to look at.');
    }
    const from = seconds(input, 'from');
    const to = seconds(input, 'to');
    if (from !== undefined && to !== undefined && to <= from) {
      throw new Error('video.read: "to" has to be after "from".');
    }
    if (typeof context?.attachImage !== 'function') {
      throw new Error('This Stratus host cannot hand images to the model, so video.read has no way to show a frame.');
    }
    const settings = settingsFor(config, session.agent.id, workspaces);
    if ((await canonicalRoots(settings.roots)).length === 0) {
      throw new Error(
        `video.read has no folder it may read for this agent. Set roots under plugins["${PLUGIN_NAME}"], `
        + 'or run it on a Stratus host that gives each agent a workspace.',
      );
    }
    const resolved = await resolveWithinRoots(settings.roots, requested);
    if (resolved.kind !== 'file') {
      throw new Error(`${requested} is not a file.`);
    }
    const protectedMatch = await (await protectedPathGuard(protectedPaths))(resolved.path, resolved.identity);
    if (protectedMatch !== undefined) {
      throw new Error(`Refusing ${requested}: it is inside ${protectedMatch}, which Stratus keeps from every agent whatever its roots allow.`);
    }
    const container = await withOpen(resolved, async (handle) => {
      const head = Buffer.alloc(SNIFF_BYTES);
      const { bytesRead } = await handle.read(head, 0, SNIFF_BYTES, 0);
      return sniffContainer(head.subarray(0, bytesRead));
    });
    if (container === undefined) {
      throw new Error(`${requested} is not an MP4, QuickTime, WebM or Matroska video, so video.read cannot open it.`);
    }

    const signal = context.signal;
    const deadline = Date.now() + settings.timeoutMs;
    const runs = { ffmpeg: settings.ffmpeg, ffprobe: settings.ffprobe, container, signal, deadline };
    const info = await withOpen(resolved, (handle) => probe({ ...runs, fd: handle.fd }));
    if (!info.hasVideo) {
      throw new Error(`${requested} has no video stream${info.hasAudio ? ' (it is audio only)' : ''}.`);
    }
    if (info.duration !== undefined && from !== undefined && from >= info.duration) {
      throw new Error(`video.read: the video is ${formatTime(info.duration)} long, so "from" ${from} is past its end.`);
    }
    const start = from ?? 0;
    const stop = to !== undefined && info.duration !== undefined ? Math.min(to, info.duration) : to;
    const scanned = await withOpen(resolved, (handle) =>
      scan({ ...runs, fd: handle.fd, start, ...(stop !== undefined ? { length: stop - start } : {}) }));
    if (scanned.lastTime === undefined) {
      const until = stop ?? info.duration;
      throw new Error(
        `${requested} has no video frames ${until !== undefined ? `between ${formatTime(start)} and ${formatTime(until)}` : `after ${formatTime(start)}`}`
        + (info.duration !== undefined && from !== undefined ? `; its video may end before the file's ${formatTime(info.duration)}.` : '.'),
      );
    }
    // Where the video really ends: the scene pass saw its last frame. A
    // header can say more (a longer audio track, an overstated length), and
    // frames picked past the real end would all come back empty.
    const videoEnd = scanned.lastTime + 1 / SCAN_FPS;
    const end = Math.min(stop ?? info.duration ?? videoEnd, videoEnd);
    const picked = pickFrames({ start, end, scenes: scanned.scenes, max: MAX_FRAMES });

    const frames = [];
    const notShown = [];
    for (const wanted of picked.times) {
      let time = wanted;
      let jpeg = await withOpen(resolved, (handle) => frameAt({ ...runs, fd: handle.fd, time }));
      if (jpeg === undefined && time > start) {
        // Past the last decodable frame (a header that overstates the
        // length): a second earlier finds the real last frame.
        time = Math.max(start, time - 1);
        jpeg = await withOpen(resolved, (handle) => frameAt({ ...runs, fd: handle.fd, time }));
      }
      if (jpeg === undefined) {
        notShown.push({ at: formatTime(time), reason: 'no frame there' });
        continue;
      }
      try {
        context.attachImage({ mediaType: 'image/jpeg', data: jpeg.toString('base64'), name: `frame at ${formatTime(time)}.jpg` });
        frames.push({ at: formatTime(time), seconds: Math.round(time * 1000) / 1000 });
      } catch (error) {
        notShown.push({ at: formatTime(time), reason: error instanceof Error ? error.message : String(error) });
      }
    }
    if (frames.length === 0) {
      throw new Error(`video.read could not take any frame from ${requested}.`);
    }

    return {
      path: path.relative(resolved.root, resolved.path) || path.basename(resolved.path),
      // The video's own length when the whole of it was scanned; the
      // header's when only a stretch was.
      ...(from === undefined && to === undefined
        ? { length: formatTime(info.duration !== undefined ? Math.min(info.duration, videoEnd) : videoEnd) }
        : info.duration !== undefined ? { length: formatTime(info.duration) } : {}),
      ...(from !== undefined || to !== undefined ? { stretch: { from: formatTime(start), to: formatTime(end) } } : {}),
      ...(info.width !== undefined ? { size: `${info.width}×${info.height}` } : {}),
      frames,
      sceneChanges: picked.sceneChanges,
      ...(picked.sceneChangesLeftOut > 0
        ? { sceneChangesNotShown: picked.sceneChangesLeftOut, hint: 'Pass from/to to look closer at a stretch.' }
        : {}),
      ...(notShown.length > 0 ? { notShown } : {}),
      ...(info.hasAudio ? { audio: 'This video has sound, which video.read cannot hear.' } : {}),
    };
  },
});

export const createPlugin = (config = {}) => ({
  name: 'video',
  setup(context) {
    context.tools.register(createVideoReadTool(config, {
      workspaces: context.workspaces,
      protectedPaths: context.protectedPaths,
    }));
  },
});
