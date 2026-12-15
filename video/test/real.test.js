// video.read against the real ffmpeg, on clips generated here: a blue screen
// that cuts to a test pattern at 2 s, with a tone under it, as MP4 (its
// index at the end, so ffmpeg has to seek the descriptor it is handed) and
// as WebM. Skipped where ffmpeg isn't installed, unless
// VIDEO_REQUIRE_FFMPEG=1 (CI sets it), when a missing ffmpeg fails.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createImageCollector, imageDimensions } from '@stratusagent/core';

import { createVideoReadTool } from '../index.js';

const installed = ['ffmpeg', 'ffprobe'].every((binary) => spawnSync(binary, ['-version']).status === 0);
const required = process.env.VIDEO_REQUIRE_FFMPEG === '1';
const skip = installed ? false : 'ffmpeg is not installed here';

if (required) {
  test('ffmpeg and ffprobe are installed', () => {
    assert.ok(installed, 'VIDEO_REQUIRE_FFMPEG=1, but ffmpeg or ffprobe is not on PATH');
  });
}

const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'video-real-')));
const workspace = path.join(base, 'ava', 'workspace');
const session = { id: 's-1', agent: { id: 'ava', name: 'Ava' } };
const tool = createVideoReadTool({}, {
  workspaces: { forAgent: (agentId) => path.join(base, agentId, 'workspace'), prepare: () => workspace, all: async () => [] },
});

const generate = (name, encode, { audioSeconds = 4 } = {}) => {
  mkdirSync(workspace, { recursive: true });
  const result = spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=blue:s=1280x720:d=2:r=10',
    '-f', 'lavfi', '-i', 'testsrc=s=1280x720:d=2:r=10',
    '-f', 'lavfi', '-i', `sine=f=440:d=${audioSeconds}`,
    '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
    '-map', '[v]', '-map', '2:a',
    ...encode,
    path.join(workspace, name),
  ]);
  assert.equal(result.status, 0, `ffmpeg could not make ${name}: ${result.stderr}`);
};

const look = async (input) => {
  const collector = createImageCollector();
  const output = await tool.execute(input, session, { attachImage: collector.attach });
  return { output, images: collector.images() };
};

test('an MP4 screen recording: first and last frame, the cut at 2 s, scaled to 1024 px, sound noted', { skip }, async () => {
  generate('clip.mp4', ['-c:v', 'mpeg4', '-q:v', '5', '-c:a', 'aac', '-shortest']);
  const { output, images } = await look({ path: 'clip.mp4' });

  assert.equal(output.length, '0:04.0');
  assert.equal(output.size, '1280×720');
  assert.equal(output.notShown, undefined, `every picked frame came out: ${JSON.stringify(output.notShown)}`);
  assert.equal(output.frames[0].at, '0:00.0');
  assert.ok(output.frames.at(-1).seconds > 3.5, `last frame near the end: ${output.frames.at(-1).seconds}`);
  assert.ok(output.sceneChanges >= 1, 'the cut is found');
  assert.ok(output.frames.some((frame) => Math.abs(frame.seconds - 2) <= 0.2), `a frame at the cut: ${JSON.stringify(output.frames)}`);
  assert.ok(output.frames.length >= 6 && output.frames.length <= 12);
  assert.match(output.audio, /cannot hear/);

  assert.equal(images.length, output.frames.length);
  const first = Buffer.from(images[0].data, 'base64');
  assert.deepEqual(imageDimensions(first, 'image/jpeg'), { width: 1024, height: 576 });
});

test('a stretch of the same recording', { skip }, async () => {
  generate('clip2.mp4', ['-c:v', 'mpeg4', '-q:v', '5', '-an']);
  const { output } = await look({ path: 'clip2.mp4', from: 1, to: 3 });
  assert.deepEqual(output.stretch, { from: '0:01.0', to: '0:03.0' });
  assert.ok(output.frames.every((frame) => frame.seconds >= 1 && frame.seconds <= 3), JSON.stringify(output.frames));
  assert.ok(output.frames.some((frame) => Math.abs(frame.seconds - 2) <= 0.2), `a frame at the cut: ${JSON.stringify(output.frames)}`);
  assert.equal(output.audio, undefined);
});

test('a WebM recording', { skip }, async () => {
  generate('clip.webm', ['-c:v', 'libvpx', '-b:v', '300k', '-an']);
  const { output, images } = await look({ path: 'clip.webm' });
  assert.equal(output.notShown, undefined, JSON.stringify(output.notShown));
  assert.ok(output.frames.length >= 6, JSON.stringify(output.frames));
  assert.ok(output.frames.some((frame) => Math.abs(frame.seconds - 2) <= 0.2), JSON.stringify(output.frames));
  assert.equal(images.length, output.frames.length);
});

test('a recording whose sound runs on after the picture ends', { skip }, async () => {
  generate('talk.mp4', ['-c:v', 'mpeg4', '-q:v', '5', '-c:a', 'aac'], { audioSeconds: 10 });
  const { output, images } = await look({ path: 'talk.mp4' });
  assert.equal(output.notShown, undefined, JSON.stringify(output.notShown));
  assert.equal(output.length, '0:04.0', 'the picture\'s length, not the sound\'s');
  assert.ok(output.frames.every((frame) => frame.seconds < 4.1), JSON.stringify(output.frames));
  assert.ok(output.frames.at(-1).seconds > 3.5, JSON.stringify(output.frames));
  assert.equal(images.length, output.frames.length);
});
