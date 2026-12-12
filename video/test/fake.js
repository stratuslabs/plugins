// A fake ffmpeg and ffprobe for the tool's tests. Both are one Node script
// that reads the video only through descriptor 3, the way the real ones are
// handed it, and answers from a JSON description stored in the "video"
// after a real MP4 or WebM header. Each run's arguments go to a log, so a
// test can see what ffmpeg was asked and that it never saw the path.

import { chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FRAME = readFileSync(new URL('./fixtures/frame.jpg', import.meta.url));

const SCRIPT = (log, frame) => `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ bin: require('node:path').basename(process.argv[1]), args }) + '\\n');
let bytes;
try {
  bytes = fs.readFileSync('/dev/fd/3');
} catch (error) {
  process.stderr.write('no input on descriptor 3: ' + error.message + '\\n');
  process.exit(1);
}
const spec = JSON.parse(bytes.toString('latin1').slice(bytes.indexOf(10) + 1));
const option = (name) => { const at = args.indexOf(name); return at === -1 ? undefined : Number(args[at + 1]); };
const finish = () => {
  if (args.includes('-show_entries')) {
    const streams = [{ codec_type: 'video', width: spec.width ?? 1920, height: spec.height ?? 1080 }];
    if (spec.audio) streams.push({ codec_type: 'audio' });
    process.stdout.write(JSON.stringify({ format: spec.duration === undefined ? {} : { duration: String(spec.duration) }, streams }));
    return;
  }
  if (args.includes('null')) {
    if (spec.failScan) { process.stderr.write('[mov,mp4 @ 0x1] moov atom not found\\n/dev/fd/3: Invalid data found when processing input\\n'); process.exit(1); }
    const start = option('-ss') ?? 0;
    const end = Math.min(spec.decoded ?? spec.duration, option('-t') === undefined ? Infinity : start + option('-t'));
    let n = 0;
    for (let t = start; t < end; t = Math.round((t + 0.2) * 1000) / 1000) {
      const scene = (spec.scenes ?? []).find(([at]) => Math.abs(at - t) < 0.1);
      process.stderr.write('[Parsed_metadata_3 @ 0x1] frame:' + n + ' pts:' + n + ' pts_time:' + (Math.round((t - start) * 1000) / 1000) + '\\n');
      process.stderr.write('[Parsed_metadata_3 @ 0x1] lavfi.scene_score=' + (scene ? scene[1] : 0.001).toFixed(6) + '\\n');
      n += 1;
    }
    return;
  }
  if (args.includes('image2pipe')) {
    const at = option('-ss');
    if (at >= (spec.decoded ?? spec.duration)) return;
    process.stdout.write(Buffer.from(${JSON.stringify(frame.toString('base64'))}, 'base64'));
    return;
  }
  process.exit(2);
};
if (spec.sleep && args.includes('null')) {
  fs.writeFileSync(${JSON.stringify(log)} + '.sleeping', String(process.pid));
  setTimeout(finish, spec.sleep * 1000);
}
else finish();
`;

/** A temp directory with fake `ffmpeg` and `ffprobe`, and where their runs are logged. */
export const makeFakes = () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'video-fake-')));
  const log = path.join(dir, 'runs.jsonl');
  writeFileSync(log, '');
  for (const name of ['ffmpeg', 'ffprobe']) {
    writeFileSync(path.join(dir, name), SCRIPT(log, FRAME));
    chmodSync(path.join(dir, name), 0o755);
  }
  return {
    ffmpegPath: path.join(dir, 'ffmpeg'),
    ffprobePath: path.join(dir, 'ffprobe'),
    runs: () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)),
    /** The pid of a scan that is sleeping (`sleep` in the spec), once it has started. */
    sleeping: () => {
      try {
        return Number(readFileSync(`${log}.sleeping`, 'utf8'));
      } catch {
        return undefined;
      }
    },
  };
};

const MP4_HEAD = Buffer.from([0, 0, 0, 0x18, ...Buffer.from('ftypisom')]);
const WEBM_HEAD = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]);

/** A "video" the fakes can read: a real container header, then what they should report. */
export const writeVideo = (file, spec, { container = 'mp4' } = {}) => {
  writeFileSync(file, Buffer.concat([container === 'webm' ? WEBM_HEAD : MP4_HEAD, Buffer.from(`\n${JSON.stringify(spec)}`)]));
  return file;
};
