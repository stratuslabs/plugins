import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createImageCollector } from '@stratusagent/core';

import { createPlugin, createVideoReadTool, MAX_FRAMES } from '../index.js';
import { makeFakes, writeVideo } from './fake.js';

const ava = { id: 's-1', agent: { id: 'ava', name: 'Ava' } };
const bob = { id: 's-2', agent: { id: 'bob', name: 'Bob' } };

const tempDir = (name) => realpathSync(mkdtempSync(path.join(os.tmpdir(), `video-${name}-`)));

/** A workspace per agent, the way the daemon's PluginContext.workspaces answers. */
const workspacesUnder = (base) => ({
  forAgent: (agentId) => path.join(base, agentId, 'workspace'),
  prepare: (agentId) => path.join(base, agentId, 'workspace'),
  all: async () => [],
});

const setUp = (config = {}) => {
  const base = tempDir('agents');
  for (const agent of ['ava', 'bob']) {
    mkdirSync(path.join(base, agent, 'workspace', 'attachments'), { recursive: true });
  }
  const fakes = makeFakes();
  const tool = createVideoReadTool(
    { ffmpegPath: fakes.ffmpegPath, ffprobePath: fakes.ffprobePath, ...config },
    { workspaces: workspacesUnder(base) },
  );
  const workspace = (agent = 'ava') => path.join(base, agent, 'workspace');
  return { base, fakes, tool, workspace };
};

const call = async (tool, input, session = ava, extra = {}) => {
  const collector = createImageCollector();
  const output = await tool.execute(input, session, { attachImage: collector.attach, ...extra });
  return { output, images: collector.images() };
};

test('setup registers video.read: safe, read-only, and its output labeled external', () => {
  const registered = [];
  createPlugin().setup({ tools: { register: (tool) => registered.push(tool) } });
  assert.equal(registered.length, 1);
  const [tool] = registered;
  assert.equal(tool.name, 'video.read');
  assert.equal(tool.risk, 'safe');
  assert.equal(tool.readOnly, true);
  assert.equal(tool.outputTrust, 'external');
  assert.deepEqual(tool.parameters.required, ['path']);
});

test('a video in the agent\'s workspace is shown as up to 12 frames, scene changes included, each with its timestamp', async () => {
  const { fakes, tool, workspace } = setUp();
  writeVideo(path.join(workspace(), 'attachments', 'clip.mp4'), { duration: 30, scenes: [[10, 0.6], [20, 0.4]], audio: true, width: 2560, height: 1440 });
  const { output, images } = await call(tool, { path: 'attachments/clip.mp4' });

  assert.equal(images.length, MAX_FRAMES);
  assert.ok(images.every((image) => image.mediaType === 'image/jpeg'));
  assert.equal(output.frames.length, MAX_FRAMES);
  assert.equal(output.frames[0].at, '0:00.0');
  assert.ok(output.frames.some((frame) => frame.at === '0:10.0'), 'the change at 10 s is shown');
  assert.ok(output.frames.some((frame) => frame.at === '0:20.0'), 'the change at 20 s is shown');
  assert.equal(images[0].name, 'frame at 0:00.0.jpg', 'images come in the order the result lists them');
  assert.equal(output.path, path.join('attachments', 'clip.mp4'));
  assert.equal(output.length, '0:30.0');
  assert.equal(output.size, '2560×1440');
  assert.equal(output.sceneChanges, 2);
  assert.match(output.audio, /cannot hear/);

  const runs = fakes.runs();
  assert.equal(runs.filter((run) => run.bin === 'ffprobe').length, 1);
  assert.equal(runs.filter((run) => run.args.includes('null')).length, 1, 'one scene pass');
  assert.equal(runs.filter((run) => run.args.includes('image2pipe')).length, MAX_FRAMES, 'one run per frame');
  for (const run of runs) {
    const input = run.args.indexOf('/dev/fd/3');
    assert.ok(input > 0, 'ffmpeg reads the checked file through the descriptor it was handed');
    assert.ok(!run.args.some((arg) => arg.includes('clip.mp4')), 'and never sees the path');
    assert.deepEqual(run.args.slice(run.args.indexOf('-protocol_whitelist'), run.args.indexOf('-protocol_whitelist') + 4), ['-protocol_whitelist', 'file', '-f', 'mov']);
  }
});

test('a WebM recording is read with the matroska demuxer', async () => {
  const { fakes, tool, workspace } = setUp();
  writeVideo(path.join(workspace(), 'screen.webm'), { duration: 4 }, { container: 'webm' });
  const { output } = await call(tool, { path: 'screen.webm' });
  assert.ok(output.frames.length >= 2);
  assert.ok(fakes.runs().every((run) => run.args[run.args.indexOf('-f') + 1] === 'matroska'));
  assert.equal(output.audio, undefined, 'a silent video says nothing about sound');
});

test('a path outside the roots is refused before ffmpeg runs', async () => {
  const { fakes, tool, workspace } = setUp();
  const outside = tempDir('outside');
  writeVideo(path.join(outside, 'secret.mp4'), { duration: 5 });
  await assert.rejects(call(tool, { path: path.join(outside, 'secret.mp4') }), /outside every root/);
  await assert.rejects(call(tool, { path: '../../../outside.mp4' }), /outside every root|No such file|does not resolve/);
  // A symlink inside the workspace pointing out of it is the same refusal.
  symlinkSync(path.join(outside, 'secret.mp4'), path.join(workspace(), 'link.mp4'));
  await assert.rejects(call(tool, { path: 'link.mp4' }), /outside every root/);
  assert.deepEqual(fakes.runs(), []);
});

test('each agent reads only its own roots, resolved per call', async () => {
  const { tool, workspace } = setUp();
  writeVideo(path.join(workspace('bob'), 'bob.mp4'), { duration: 3 });
  await assert.rejects(call(tool, { path: path.join(workspace('bob'), 'bob.mp4') }, ava), /outside every root/);
  const { output } = await call(tool, { path: 'bob.mp4' }, bob);
  assert.ok(output.frames.length >= 2);

  // Configured roots replace the workspace, per agent the way tool-fs's do.
  const shared = tempDir('shared');
  writeVideo(path.join(shared, 'demo.mp4'), { duration: 3 });
  const configured = setUp({ roots: [shared], agents: { bob: { roots: [tempDir('bob-only')] } } });
  assert.ok((await call(configured.tool, { path: path.join(shared, 'demo.mp4') }, ava)).output.frames.length >= 2);
  await assert.rejects(call(configured.tool, { path: path.join(shared, 'demo.mp4') }, bob), /outside every root/);
});

test('a file that is not an MP4, QuickTime, WebM or Matroska video is refused, whatever its name', async () => {
  const { fakes, tool, workspace } = setUp();
  writeFileSync(path.join(workspace(), 'playlist.mp4'), '#EXTM3U\n#EXT-X-VERSION:3\nfile:///etc/passwd\n');
  await assert.rejects(call(tool, { path: 'playlist.mp4' }), /not an MP4, QuickTime, WebM or Matroska video/);
  mkdirSync(path.join(workspace(), 'folder.mp4'));
  await assert.rejects(call(tool, { path: 'folder.mp4' }), /not a file/);
  assert.deepEqual(fakes.runs(), []);
});

test('a protected path is refused even inside the roots', async () => {
  const base = tempDir('protected');
  mkdirSync(path.join(base, 'ava', 'workspace', 'keep'), { recursive: true });
  const fakes = makeFakes();
  const tool = createVideoReadTool(
    { ffmpegPath: fakes.ffmpegPath, ffprobePath: fakes.ffprobePath },
    {
      workspaces: workspacesUnder(base),
      protectedPaths: { all: async () => [path.join(base, 'ava', 'workspace', 'keep')], exempt: async () => [] },
    },
  );
  writeVideo(path.join(base, 'ava', 'workspace', 'keep', 'x.mp4'), { duration: 3 });
  await assert.rejects(call(tool, { path: 'keep/x.mp4' }), /keeps from every agent/);
  assert.deepEqual(fakes.runs(), []);
});

test('without ffmpeg the call says what to install and where to point it', async () => {
  const base = tempDir('noffmpeg');
  mkdirSync(path.join(base, 'ava', 'workspace'), { recursive: true });
  writeVideo(path.join(base, 'ava', 'workspace', 'a.mp4'), { duration: 3 });
  const tool = createVideoReadTool(
    { ffmpegPath: path.join(base, 'missing', 'ffmpeg'), ffprobePath: path.join(base, 'missing', 'ffprobe') },
    { workspaces: workspacesUnder(base) },
  );
  await assert.rejects(call(tool, { path: 'a.mp4' }), (error) => {
    assert.match(error.message, /needs ffmpeg and ffprobe/);
    assert.match(error.message, /brew install ffmpeg/);
    assert.match(error.message, /apt-get install ffmpeg/);
    assert.match(error.message, /ffmpegPath/);
    return true;
  });
});

test('a host that cannot carry images gets a plain refusal', async () => {
  const { fakes, tool, workspace } = setUp();
  writeVideo(path.join(workspace(), 'a.mp4'), { duration: 3 });
  await assert.rejects(tool.execute({ path: 'a.mp4' }, ava, {}), /cannot hand images to the model/);
  assert.deepEqual(fakes.runs(), []);
});

test('from/to looks at one stretch, and a start past the end is refused', async () => {
  const { fakes, tool, workspace } = setUp();
  writeVideo(path.join(workspace(), 'long.mp4'), { duration: 120, scenes: [[5, 0.9], [45, 0.5], [100, 0.9]] });
  const { output } = await call(tool, { path: 'long.mp4', from: 40, to: 50 });
  assert.deepEqual(output.stretch, { from: '0:40.0', to: '0:50.0' });
  assert.equal(output.frames[0].at, '0:40.0');
  assert.ok(output.frames.some((frame) => frame.at === '0:45.0'));
  assert.ok(output.frames.every((frame) => frame.seconds >= 40 && frame.seconds <= 50));
  assert.equal(output.sceneChanges, 1);
  const scanRun = fakes.runs().find((run) => run.args.includes('null'));
  assert.equal(scanRun.args[scanRun.args.indexOf('-ss') + 1], '40');
  assert.equal(scanRun.args[scanRun.args.indexOf('-t') + 1], '10');

  await assert.rejects(call(tool, { path: 'long.mp4', from: 130 }), /past its end/);
  await assert.rejects(call(tool, { path: 'long.mp4', from: 10, to: 5 }), /"to" has to be after "from"/);
  await assert.rejects(call(tool, { path: 'long.mp4', from: -1 }), /0 or more/);
});

test('a video whose header gives no length is measured by the scene pass', async () => {
  const { tool, workspace } = setUp();
  writeVideo(path.join(workspace(), 'recorded.webm'), { decoded: 8 }, { container: 'webm' });
  const { output } = await call(tool, { path: 'recorded.webm' });
  assert.equal(output.length, '0:08.0', 'its length is what the scan saw');
  assert.ok(output.frames.at(-1).seconds > 7, `last frame near the 8 s end: ${output.frames.at(-1).seconds}`);
});

test('a header that overstates the length still ends on the real last frame', async () => {
  const { tool, workspace } = setUp();
  writeVideo(path.join(workspace(), 'short.mp4'), { duration: 10, decoded: 9.5 });
  const { output } = await call(tool, { path: 'short.mp4' });
  assert.equal(output.notShown, undefined);
  assert.ok(output.frames.at(-1).seconds < 9.5);
});

test('a video track shorter than the file (longer audio) gets its frames from the video, not past its end', async () => {
  const { tool, workspace } = setUp();
  writeVideo(path.join(workspace(), 'talk.mp4'), { duration: 60, decoded: 5, audio: true });
  const { output, images } = await call(tool, { path: 'talk.mp4' });
  assert.equal(output.notShown, undefined, JSON.stringify(output.notShown));
  assert.ok(output.frames.length >= 6, JSON.stringify(output.frames));
  assert.ok(output.frames.every((frame) => frame.seconds < 5), JSON.stringify(output.frames));
  assert.ok(output.frames.at(-1).seconds > 4, 'the last video frame is shown');
  assert.equal(output.length, '0:05.0', 'the length is the video\'s');
  assert.equal(images.length, output.frames.length);

  // A stretch past the end of the video track says so plainly.
  await assert.rejects(call(tool, { path: 'talk.mp4', from: 20, to: 30 }), /no video frames between 0:20.0 and 0:30.0/);
});

test('ffmpeg\'s own error reaches the agent', async () => {
  const { tool, workspace } = setUp();
  writeVideo(path.join(workspace(), 'broken.mp4'), { duration: 5, failScan: true });
  await assert.rejects(call(tool, { path: 'broken.mp4' }), /ffmpeg could not read the video: \/dev\/fd\/3: Invalid data found/);
});

test('a frame the host turns away is reported, and the rest are still shown', async () => {
  const { tool, workspace } = setUp();
  writeVideo(path.join(workspace(), 'a.mp4'), { duration: 30 });
  const shown = [];
  let calls = 0;
  const output = await tool.execute({ path: 'a.mp4' }, ava, {
    attachImage: (image) => {
      calls += 1;
      if (calls === 3) {
        throw new Error('One call can return at most 20971520 bytes of images.');
      }
      shown.push(image);
    },
  });
  assert.equal(shown.length, MAX_FRAMES - 1);
  assert.equal(output.frames.length, MAX_FRAMES - 1);
  assert.equal(output.notShown.length, 1);
  assert.match(output.notShown[0].reason, /at most 20971520 bytes/);
});

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const until = async (check) => {
  for (let tries = 0; tries < 200; tries += 1) {
    const value = check();
    if (value) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('gave up waiting');
};

test('cancelling the turn kills the ffmpeg that is running', async () => {
  const { fakes, tool, workspace } = setUp();
  writeVideo(path.join(workspace(), 'slow.mp4'), { duration: 30, sleep: 30 });
  const controller = new AbortController();
  const pending = call(tool, { path: 'slow.mp4' }, ava, { signal: controller.signal });
  const pid = await until(fakes.sleeping);
  assert.ok(alive(pid), 'the scene pass is running');
  const started = Date.now();
  controller.abort(new Error('The turn was cancelled.'));
  await assert.rejects(pending, /The turn was cancelled/);
  assert.ok(Date.now() - started < 3000, 'it stopped promptly');
  await until(() => !alive(pid));
});

test('a call over its time limit kills ffmpeg and says so', async () => {
  const { fakes, tool, workspace } = setUp({ timeoutSeconds: 4 });
  writeVideo(path.join(workspace(), 'slow.mp4'), { duration: 30, sleep: 30 });
  const started = Date.now();
  const pending = call(tool, { path: 'slow.mp4' });
  pending.catch(() => {});
  const pid = await until(fakes.sleeping);
  await assert.rejects(pending, /time limit for this call ran out/);
  assert.ok(Date.now() - started < 8000);
  await until(() => !alive(pid));
});
