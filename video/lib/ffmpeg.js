// The three ffmpeg runs video.read makes: ffprobe for the video's length and
// streams, one pass for scene-change scores, and one short run per frame.
//
// ffmpeg never opens the path itself. The caller opens the file it checked
// (no symlinks, the same inode) and each run reads that open file as
// /dev/fd/3, so a name swapped between the check and the run changes
// nothing. The container is named (`-f mov` / `-f matroska`) and only the
// file protocol is allowed, so the input can't send ffmpeg to other files
// or URLs.

import { spawn } from 'node:child_process';

/** The input every run reads: the open file handed over as descriptor 3. */
export const INPUT = '/dev/fd/3';

/** Frames per second the scene pass looks at. Enough to catch a cut, cheap on a long recording. */
export const SCAN_FPS = 5;

/** A scene score (0 to 1) at or above this counts as a change. A starting value, not a measured one. */
export const SCENE_FLOOR = 0.15;

/** The longest side of a frame handed to the model, never upscaled. */
export const FRAME_MAX_SIDE = 1024;

const MAX_FRAME_BYTES = 5 * 1024 * 1024;
const STDERR_TAIL = 2000;

export const INSTALL_HINT =
  'Install it on the host that runs Stratus (macOS: `brew install ffmpeg`; Debian or Ubuntu: `apt-get install ffmpeg`), '
  + 'or set ffmpegPath and ffprobePath under plugins["@stratusagent/plugin-video"] if it is installed off the daemon\'s PATH.';

export class FfmpegMissingError extends Error {
  constructor(binary) {
    super(`video.read needs ffmpeg and ffprobe, and \`${binary}\` was not found. ${INSTALL_HINT}`);
    this.name = 'FfmpegMissingError';
  }
}

export class FfmpegFailedError extends Error {
  constructor(what, detail) {
    super(`ffmpeg could not ${what}${detail ? `: ${detail}` : '.'}`);
    this.name = 'FfmpegFailedError';
  }
}

const lastLine = (text) => text.trim().split('\n').filter(Boolean).at(-1)?.replace(/^\[[^\]]*\]\s*/, '').trim() ?? '';

/**
 * Run one ffmpeg or ffprobe process reading the open file `fd` as
 * descriptor 3. Resolves with stdout once it exits 0. `onStderrLine` sees
 * each stderr line as it arrives, so a long scan is never held in memory.
 * The signal and the deadline both kill the process.
 */
export const run = (binary, args, { fd, signal, deadline, maxStdout = MAX_FRAME_BYTES, onStderrLine } = {}) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('The call was cancelled.'));
      return;
    }
    const remaining = deadline === undefined ? undefined : deadline - Date.now();
    if (remaining !== undefined && remaining <= 0) {
      reject(new FfmpegFailedError('finish in time', 'the time limit for this call ran out'));
      return;
    }
    let child;
    try {
      child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe', fd ?? 'ignore'] });
    } catch (error) {
      reject(error.code === 'ENOENT' ? new FfmpegMissingError(binary) : error);
      return;
    }
    const chunks = [];
    let size = 0;
    let tail = '';
    let partial = '';
    let failure;
    const kill = (reason) => {
      if (failure === undefined) {
        failure = reason;
      }
      child.kill('SIGKILL');
    };
    const timer = remaining === undefined
      ? undefined
      : setTimeout(() => kill(new FfmpegFailedError('finish in time', 'the time limit for this call ran out')), remaining);
    const onAbort = () => kill(signal.reason ?? new Error('The call was cancelled.'));
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxStdout) {
        kill(new FfmpegFailedError('produce a frame small enough', `it was over ${maxStdout} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (text) => {
      tail = (tail + text).slice(-STDERR_TAIL);
      if (onStderrLine) {
        const lines = (partial + text).split('\n');
        partial = lines.pop() ?? '';
        for (const line of lines) {
          onStderrLine(line);
        }
      }
    });
    child.on('error', (error) => {
      failure ??= error.code === 'ENOENT' ? new FfmpegMissingError(binary) : error;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (onStderrLine && partial) {
        onStderrLine(partial);
      }
      if (failure !== undefined) {
        reject(failure);
      } else if (code !== 0) {
        reject(new FfmpegFailedError('read the video', lastLine(tail) || `exit code ${code}`));
      } else {
        resolve(Buffer.concat(chunks));
      }
    });
  });

const inputArgs = (container) => ['-protocol_whitelist', 'file', '-f', container];

/** ffprobe's JSON for one video: its length (when known) and which streams it has. */
export const parseProbe = (json) => {
  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new FfmpegFailedError('read the video', 'ffprobe gave no readable answer');
  }
  const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
  const video = streams.find((stream) => stream?.codec_type === 'video');
  const seconds = (value) => {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : undefined;
  };
  const duration = seconds(parsed?.format?.duration)
    ?? streams.map((stream) => seconds(stream?.duration)).filter((value) => value !== undefined).sort((a, b) => b - a)[0];
  return {
    hasVideo: video !== undefined,
    hasAudio: streams.some((stream) => stream?.codec_type === 'audio'),
    ...(duration !== undefined ? { duration } : {}),
    ...(Number.isInteger(video?.width) && Number.isInteger(video?.height) ? { width: video.width, height: video.height } : {}),
  };
};

export const probe = async ({ ffprobe, container, fd, signal, deadline }) => {
  const stdout = await run(
    ffprobe,
    ['-v', 'error', ...inputArgs(container), '-show_entries', 'format=duration:stream=codec_type,width,height,duration', '-of', 'json', INPUT],
    { fd, signal, deadline, maxStdout: 1024 * 1024 },
  );
  return parseProbe(stdout.toString('utf8'));
};

/**
 * Collects the scene pass's `metadata=print` lines into each sampled
 * frame's time and score, and the last time seen (the length of a video
 * whose header doesn't say).
 */
export const createScanParser = (offset = 0) => {
  const frames = [];
  let time;
  let lastTime;
  return {
    line(text) {
      const at = /pts_time:\s*(-?[\d.]+(?:e-?\d+)?)/.exec(text);
      if (at) {
        time = Number(at[1]) + offset;
        if (Number.isFinite(time)) {
          lastTime = lastTime === undefined ? time : Math.max(lastTime, time);
        }
        return;
      }
      const score = /lavfi\.scene_score=([\d.]+)/.exec(text);
      if (score && time !== undefined && Number.isFinite(time)) {
        frames.push({ time, score: Number(score[1]) });
      }
    },
    result: () => ({
      scenes: frames.filter((frame) => frame.score >= SCENE_FLOOR),
      ...(lastTime !== undefined ? { lastTime } : {}),
    }),
  };
};

/** Scene scores over the stretch from `start` for `length` seconds (the whole video when undefined). */
export const scan = async ({ ffmpeg, container, fd, signal, deadline, start = 0, length }) => {
  const parser = createScanParser(start);
  await run(
    ffmpeg,
    [
      '-hide_banner', '-nostdin', '-nostats', '-loglevel', 'info',
      ...inputArgs(container),
      ...(start > 0 ? ['-ss', String(start)] : []),
      ...(length !== undefined ? ['-t', String(length)] : []),
      '-i', INPUT,
      '-an', '-sn', '-dn',
      '-vf', `fps=${SCAN_FPS},scale=320:-2,select='gte(scene,0)',metadata=print:key=lavfi.scene_score`,
      '-f', 'null', '-',
    ],
    { fd, signal, deadline, maxStdout: 0, onStderrLine: parser.line },
  );
  return parser.result();
};

/** One frame at `time` seconds as a JPEG, or undefined when there is none there (past the last frame). */
export const frameAt = async ({ ffmpeg, container, fd, signal, deadline, time }) => {
  const stdout = await run(
    ffmpeg,
    [
      '-hide_banner', '-nostdin', '-nostats', '-loglevel', 'error',
      ...inputArgs(container),
      '-ss', time.toFixed(3),
      '-i', INPUT,
      '-an', '-sn', '-dn',
      '-frames:v', '1',
      '-vf', `scale='min(${FRAME_MAX_SIDE},iw)':'min(${FRAME_MAX_SIDE},ih)':force_original_aspect_ratio=decrease`,
      '-c:v', 'mjpeg', '-q:v', '5',
      '-f', 'image2pipe', 'pipe:1',
    ],
    { fd, signal, deadline },
  );
  const isJpeg = stdout.length > 4 && stdout[0] === 0xff && stdout[1] === 0xd8;
  return isJpeg ? stdout : undefined;
};
