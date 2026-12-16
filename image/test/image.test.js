import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createImageCollector } from '@stratusagent/core';

import { createImageGenerateTool, createPlugin, DEFAULTS, IMAGES_ENDPOINT, sniffImage } from '../index.js';

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const JPEG = fixture('orange.jpg');
const PNG = fixture('teal.png');
const OTHER_JPEG = fixture('blue.jpg');
const KEY = 'sk-test-key-not-real';

const ava = { id: 's-1', agent: { id: 'ava', name: 'Ava' } };
const bob = { id: 's-2', agent: { id: 'bob', name: 'Bob' } };

const tempDir = (name) => realpathSync(mkdtempSync(path.join(os.tmpdir(), `image-${name}-`)));

/** A workspace per agent, the way the daemon's PluginContext.workspaces answers. */
const workspacesUnder = (base) => {
  const forAgent = (agentId) => path.join(base, agentId, 'workspace');
  return {
    forAgent,
    prepare: (agentId) => {
      mkdirSync(forAgent(agentId), { recursive: true });
      return forAgent(agentId);
    },
    all: async () => [],
  };
};

/** The credential resolver the loader hands a plugin: per agent, by name. */
const credentialsOf = (keys) => ({
  async resolve(agent, name) {
    assert.equal(name, 'openai.apiKey');
    return keys[agent.id];
  },
});

const imageAnswer = (bytes, extra = {}) => new Response(JSON.stringify({
  created: 1797321600,
  data: [{ b64_json: bytes.toString('base64') }],
  output_format: 'jpeg',
  usage: { input_tokens: 12, output_tokens: 400, total_tokens: 412 },
  ...extra,
}), { status: 200, headers: { 'content-type': 'application/json' } });

const errorAnswer = (status, error) => new Response(JSON.stringify({ error }), {
  status,
  headers: { 'content-type': 'application/json' },
});

/** A fetch that records each request and answers from a queue (the last answer repeats). */
const fakeFetch = (...answers) => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const next = answers.length > 1 ? answers.shift() : answers[0];
    return typeof next === 'function' ? next(url, init) : next;
  };
  return { fetch, calls };
};

const setUp = ({ config = {}, keys = { ava: KEY, bob: 'sk-bob' }, answers = [() => imageAnswer(JPEG)], credentials, now, suffix } = {}) => {
  const base = tempDir('agents');
  const fake = fakeFetch(...answers);
  const logs = [];
  const tool = createImageGenerateTool(config, {
    workspaces: workspacesUnder(base),
    credentials: credentials === undefined ? credentialsOf(keys) : credentials ?? undefined,
    log: (line) => logs.push(line),
    fetch: fake.fetch,
    ...(now ? { now } : {}),
    ...(suffix ? { suffix } : {}),
  });
  const workspace = (agent = 'ava') => path.join(base, agent, 'workspace');
  return { base, tool, workspace, calls: fake.calls, logs };
};

const call = async (tool, input, session = ava, extra = {}) => {
  const collector = createImageCollector();
  const output = await tool.execute(input, session, { attachImage: collector.attach, ...extra });
  return { output, images: collector.images() };
};

const imagesIn = (dir) => (existsSync(path.join(dir, 'images')) ? readdirSync(path.join(dir, 'images')) : []);

test('setup registers image.generate: safe, not read-only, prompt required', () => {
  const registered = [];
  createPlugin().setup({ tools: { register: (tool) => registered.push(tool) } });
  assert.equal(registered.length, 1);
  const [tool] = registered;
  assert.equal(tool.name, 'image.generate');
  assert.equal(tool.risk, 'safe');
  assert.notEqual(tool.readOnly, true);
  assert.deepEqual(tool.parameters.required, ['prompt']);
  assert.deepEqual(tool.parameters.properties.size.enum, ['square', 'landscape', 'portrait']);
});

test('one call asks OpenAI for one image with the defaults, saves it under images/ and shows it to the agent', async () => {
  const { tool, workspace, calls, logs } = setUp();
  const { output, images } = await call(tool, { prompt: 'A cozy reading nook with a round window, warm light' });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, IMAGES_ENDPOINT);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.authorization, `Bearer ${KEY}`);
  assert.equal(calls[0].init.headers['content-type'], 'application/json');
  assert.deepEqual(calls[0].body, {
    model: DEFAULTS.model,
    prompt: 'A cozy reading nook with a round window, warm light',
    n: 1,
    size: '1024x1024',
    quality: DEFAULTS.quality,
    output_format: DEFAULTS.format,
    // A stable hash per agent, never the agent's name or the person's.
    safety_identifier: createHash('sha256').update('stratus-agent:ava').digest('hex'),
  });
  assert.equal(DEFAULTS.model, 'gpt-image-2.6-flare');
  assert.equal(DEFAULTS.format, 'jpeg');

  assert.match(output.path, /^images\/image-\d{8}-\d{6}-[0-9a-f]{6}\.jpg$/);
  const saved = path.join(workspace(), output.path);
  assert.equal(output.absolutePath, saved);
  assert.deepEqual(readFileSync(saved), JPEG);
  assert.equal(statSync(saved).mode & 0o777, 0o600);
  assert.equal(output.bytes, JPEG.length);
  assert.equal(output.model, DEFAULTS.model);
  assert.equal(output.size, '1024x1024');
  assert.equal(output.shown, true);

  assert.equal(images.length, 1);
  assert.equal(images[0].mediaType, 'image/jpeg');
  assert.deepEqual(Buffer.from(images[0].data, 'base64'), JPEG);

  // The daemon log says an image was made, for whom and how big. Never the prompt.
  assert.equal(logs.length, 1);
  assert.match(logs[0], /image\.generate for ava/);
  assert.doesNotMatch(logs.join('\n'), /reading nook/);
});

test('size picks the orientation; anything else is refused before OpenAI is asked', async () => {
  const { tool, calls } = setUp();
  await call(tool, { prompt: 'A wide mountain lake at dawn, misty', size: 'landscape' });
  await call(tool, { prompt: 'A tall lighthouse on a cliff at night', size: 'portrait' });
  assert.deepEqual(calls.map((entry) => entry.body.size), ['1536x1024', '1024x1536']);
  await assert.rejects(call(tool, { prompt: 'A small red boat on a calm sea', size: '4096x4096' }), /square, landscape or portrait/);
  assert.equal(calls.length, 2);
});

test('an empty prompt is refused before OpenAI is asked', async () => {
  const { tool, calls } = setUp();
  await assert.rejects(call(tool, { prompt: '   ' }), /needs "prompt"/);
  await assert.rejects(call(tool, {}), /needs "prompt"/);
  assert.equal(calls.length, 0);
});

test('model, quality and format come from the plugin block, per agent', async () => {
  const config = {
    quality: 'low',
    agents: { bob: { model: 'gpt-image-2.6-sunburst', quality: 'high', format: 'png' } },
  };
  const { tool, calls, workspace } = setUp({ config, answers: [() => imageAnswer(JPEG), () => imageAnswer(PNG, { output_format: 'png' })] });
  await call(tool, { prompt: 'A watercolor fox in a snowy forest' }, ava);
  const { output } = await call(tool, { prompt: 'A watercolor fox in a snowy forest' }, bob);
  assert.deepEqual(calls.map(({ body }) => [body.model, body.quality, body.output_format]), [
    [DEFAULTS.model, 'low', 'jpeg'],
    ['gpt-image-2.6-sunburst', 'high', 'png'],
  ]);
  assert.equal(calls[1].init.headers.authorization, 'Bearer sk-bob');
  assert.match(output.path, /\.png$/);
  assert.ok(existsSync(path.join(workspace('bob'), output.path)));
  assert.deepEqual(imagesIn(workspace('ava')).length, 1);
});

test('a setting outside what OpenAI takes is refused before the call', async () => {
  for (const config of [{ model: '  ' }, { quality: 'ultra' }, { format: 'gif' }, { maxImagesPerDay: -1 }, { timeoutSeconds: 1 }]) {
    const { tool, calls } = setUp({ config });
    await assert.rejects(call(tool, { prompt: 'A bowl of lemons on a blue table' }), /plugin-image/, JSON.stringify(config));
    assert.equal(calls.length, 0, JSON.stringify(config));
  }
});

test('no stored key: the call fails naming the credential to set, and nothing is sent', async () => {
  for (const keys of [{}, { ava: '' }, { ava: '   ' }]) {
    const { tool, calls } = setUp({ keys });
    await assert.rejects(call(tool, { prompt: 'A paper boat in a puddle' }), /stratus credential set openai\.apiKey/);
    assert.equal(calls.length, 0);
  }
  const { tool, calls } = setUp({ credentials: null });
  await assert.rejects(call(tool, { prompt: 'A paper boat in a puddle' }), /no credential store/i);
  assert.equal(calls.length, 0);
});

test('a key with spaces around it is sent trimmed', async () => {
  const { tool, calls } = setUp({ keys: { ava: `  ${KEY}\n` } });
  await call(tool, { prompt: 'A paper boat in a puddle' });
  assert.equal(calls[0].init.headers.authorization, `Bearer ${KEY}`);
});

test('the daily allowance is per agent, counted before the call, and not refunded when OpenAI fails', async () => {
  let clock = new Date('2026-12-15T10:00:00Z');
  const { tool, calls } = setUp({
    config: { maxImagesPerDay: 2 },
    answers: [() => errorAnswer(500, { message: 'boom', type: 'server_error' }), () => imageAnswer(JPEG)],
    now: () => clock,
  });
  await assert.rejects(call(tool, { prompt: 'A garden gnome reading a map' }), /500/);
  await call(tool, { prompt: 'A garden gnome reading a map' });
  await assert.rejects(call(tool, { prompt: 'A garden gnome reading a map' }), /used its 2 image\.generate calls for today/);
  assert.equal(calls.length, 2);
  // Another agent has its own count.
  await call(tool, { prompt: 'A garden gnome reading a map' }, bob);
  assert.equal(calls.length, 3);
  // The next UTC day starts over.
  clock = new Date('2026-12-16T00:00:01Z');
  await call(tool, { prompt: 'A garden gnome reading a map' });
  assert.equal(calls.length, 4);
});

test('maxImagesPerDay 0 turns the tool off for that agent only', async () => {
  const { tool, calls } = setUp({ config: { agents: { ava: { maxImagesPerDay: 0 } } } });
  await assert.rejects(call(tool, { prompt: 'A kite over a beach' }), /used its 0 image\.generate calls/);
  await call(tool, { prompt: 'A kite over a beach' }, bob);
  assert.equal(calls.length, 1);
});

test('OpenAI refusing the key says which credential to fix, and never repeats the key or its masked hint', async () => {
  // The second message is the shape api.openai.com really sends (checked
  // with a made-up key): the key's prefix, stars, and its last four characters.
  for (const message of [`Incorrect API key provided: ${KEY}`, 'Incorrect API key provided: sk-test-*************real. You can find your API key at https://platform.openai.com/account/api-keys.']) {
    const { tool, workspace } = setUp({ answers: [() => errorAnswer(401, { message, type: 'invalid_request_error', code: 'invalid_api_key' })] });
    const error = await call(tool, { prompt: 'A tidy desk with a plant' }).catch((caught) => caught);
    assert.ok(error instanceof Error);
    assert.match(error.message, /OpenAI refused the key in openai\.apiKey \(401\): Incorrect API key provided: \[the key\]/);
    assert.doesNotMatch(error.message, new RegExp(KEY));
    assert.ok(!error.message.includes('real.'), error.message);
    assert.ok(!error.message.includes('sk-'), error.message);
    assert.deepEqual(imagesIn(workspace()), []);
  }
});

test('a prompt OpenAI blocks says so plainly, so the agent can change it', async () => {
  const { tool, workspace } = setUp({
    answers: [() => errorAnswer(400, {
      message: 'Your request was rejected by the safety system.',
      type: 'image_generation_user_error',
      code: 'moderation_blocked',
      moderation_details: { moderation_stage: 'input', categories: ['harassment'] },
    })],
  });
  await assert.rejects(call(tool, { prompt: 'Something OpenAI will not draw' }), /OpenAI would not make this image \(moderation_blocked\).*change the prompt/s);
  assert.deepEqual(imagesIn(workspace()), []);
});

test('other OpenAI errors pass its own message on, cut short', async () => {
  const long = `Your organization must be verified to use the model. ${'x'.repeat(2000)}`;
  const { tool } = setUp({ answers: [() => errorAnswer(403, { message: long, type: 'invalid_request_error' })] });
  const error = await call(tool, { prompt: 'A tidy desk with a plant' }).catch((caught) => caught);
  assert.match(error.message, /OpenAI answered 403: Your organization must be verified/);
  assert.ok(error.message.length < 700, `${error.message.length} characters`);

  const quota = setUp({ answers: [() => errorAnswer(429, { message: 'You exceeded your current quota.', type: 'insufficient_quota', code: 'insufficient_quota' })] });
  await assert.rejects(call(quota.tool, { prompt: 'A tidy desk with a plant' }), /OpenAI answered 429 \(insufficient_quota\): You exceeded your current quota/);
});

test('an answer with no image, or bytes that are not an image, saves nothing', async () => {
  for (const answer of [
    () => new Response('not json', { status: 200 }),
    () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
    () => new Response(JSON.stringify({ data: [{ url: 'https://example.com/a.png' }] }), { status: 200 }),
    () => imageAnswer(Buffer.from('this is plain text, not a picture')),
  ]) {
    const { tool, workspace } = setUp({ answers: [answer] });
    await assert.rejects(call(tool, { prompt: 'A cat on a windowsill' }), /OpenAI/);
    assert.deepEqual(imagesIn(workspace()), []);
  }
});

test('the file extension follows the bytes OpenAI sent, not the format asked for', async () => {
  const { tool, workspace } = setUp({ answers: [() => imageAnswer(PNG, { output_format: 'png' })] });
  const { output, images } = await call(tool, { prompt: 'A cat on a windowsill' });
  assert.match(output.path, /\.png$/);
  assert.deepEqual(readFileSync(path.join(workspace(), output.path)), PNG);
  assert.equal(images[0].mediaType, 'image/png');
});

test('an answer larger than the cap is not read whole', async () => {
  const big = new Response(JSON.stringify({ data: [{ b64_json: 'A'.repeat(4096) }] }), { status: 200 });
  const base = tempDir('agents');
  const tool = createImageGenerateTool({}, {
    workspaces: workspacesUnder(base),
    credentials: credentialsOf({ ava: KEY }),
    fetch: async () => big,
    maxBytes: 1024,
  });
  await assert.rejects(call(tool, { prompt: 'A cat on a windowsill' }), /larger than 1024 bytes/);
  assert.deepEqual(imagesIn(path.join(base, 'ava', 'workspace')), []);
});

test('two images never share a file, and an existing file is never replaced', async () => {
  const { tool, workspace } = setUp();
  const first = await call(tool, { prompt: 'A cat on a windowsill' });
  const second = await call(tool, { prompt: 'A cat on a windowsill' });
  assert.notEqual(first.output.path, second.output.path);
  assert.equal(imagesIn(workspace()).length, 2);

  // Same second, same random part: the second image takes the next name
  // and the first file keeps its bytes.
  const names = ['aaaaaa', 'aaaaaa', 'bbbbbb'];
  const clash = setUp({
    answers: [() => imageAnswer(JPEG), () => imageAnswer(OTHER_JPEG)],
    now: () => new Date('2026-12-15T10:00:00Z'),
    suffix: () => names.shift(),
  });
  const kept = await call(clash.tool, { prompt: 'A cat on a windowsill' });
  const next = await call(clash.tool, { prompt: 'A cat on a windowsill' });
  assert.equal(kept.output.path, 'images/image-20261215-100000-aaaaaa.jpg');
  assert.equal(next.output.path, 'images/image-20261215-100000-bbbbbb.jpg');
  assert.deepEqual(readFileSync(path.join(clash.workspace(), kept.output.path)), JPEG);
  assert.deepEqual(readFileSync(path.join(clash.workspace(), next.output.path)), OTHER_JPEG);
  assert.equal(imagesIn(clash.workspace()).length, 2);
});

test('an images/ folder that is a symlink out of the workspace is refused, and nothing lands outside', async () => {
  const { tool, workspace } = setUp();
  const outside = tempDir('outside');
  mkdirSync(workspace(), { recursive: true });
  symlinkSync(outside, path.join(workspace(), 'images'));
  await assert.rejects(call(tool, { prompt: 'A cat on a windowsill' }));
  assert.deepEqual(readdirSync(outside), []);
});

test('a host that cannot show images still gets the file, and the result says it was not shown', async () => {
  const { tool, workspace } = setUp();
  const output = await tool.execute({ prompt: 'A cat on a windowsill' }, ava, {});
  assert.equal(output.shown, false);
  assert.ok(existsSync(path.join(workspace(), output.path)));

  const refusing = await tool.execute({ prompt: 'A cat on a windowsill' }, ava, {
    attachImage: () => { throw new Error('over the limit'); },
  });
  assert.equal(refusing.shown, false);
  assert.match(refusing.notShown, /over the limit/);
  assert.ok(existsSync(path.join(workspace(), refusing.path)));
});

test('a cancelled turn stops the request and saves nothing', async () => {
  const controller = new AbortController();
  const { tool, workspace } = setUp({
    answers: [(_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      controller.abort(new Error('turn cancelled'));
    })],
  });
  await assert.rejects(call(tool, { prompt: 'A cat on a windowsill' }, ava, { signal: controller.signal }), /turn cancelled/);
  assert.deepEqual(imagesIn(workspace()), []);
});

test('OpenAI taking longer than timeoutSeconds is named as a timeout', async () => {
  const base = tempDir('agents');
  const tool = createImageGenerateTool({ timeoutSeconds: 10 }, {
    workspaces: workspacesUnder(base),
    credentials: credentialsOf({ ava: KEY }),
    // A real request holds a socket open while it waits. This stand-in
    // holds a timer instead, since AbortSignal.timeout's own timer doesn't
    // keep Node running, and Node 22's test runner cancels a test whose
    // event loop empties.
    fetch: (_url, init) => new Promise((_resolve, reject) => {
      const open = setTimeout(() => {}, 10_000);
      init.signal.addEventListener('abort', () => {
        clearTimeout(open);
        reject(init.signal.reason);
      }, { once: true });
    }),
    timeoutMs: 20,
  });
  await assert.rejects(call(tool, { prompt: 'A cat on a windowsill' }), /OpenAI did not answer within 10 s/);
});

test('a workspace that cannot be made fails the call before anything is sent or counted', async () => {
  const fake = fakeFetch(() => imageAnswer(JPEG));
  const tool = createImageGenerateTool({ maxImagesPerDay: 1 }, {
    workspaces: { forAgent: () => '/nonexistent/ws', prepare: () => '/nonexistent/ws', all: async () => [] },
    credentials: credentialsOf({ ava: KEY }),
    fetch: fake.fetch,
  });
  await assert.rejects(call(tool, { prompt: 'A cat on a windowsill' }), /workspace/);
  await assert.rejects(call(tool, { prompt: 'A cat on a windowsill' }), /workspace/);
  assert.equal(fake.calls.length, 0);
});

test('a host without workspaces is told what is missing', async () => {
  const tool = createImageGenerateTool({}, { credentials: credentialsOf({ ava: KEY }), fetch: async () => imageAnswer(JPEG) });
  await assert.rejects(call(tool, { prompt: 'A cat on a windowsill' }), /workspace/);
});

test('sniffImage knows JPEG, PNG and WebP by their first bytes', () => {
  assert.deepEqual(sniffImage(JPEG), { extension: 'jpg', mediaType: 'image/jpeg' });
  assert.deepEqual(sniffImage(PNG), { extension: 'png', mediaType: 'image/png' });
  assert.deepEqual(
    sniffImage(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')])),
    { extension: 'webp', mediaType: 'image/webp' },
  );
  assert.equal(sniffImage(Buffer.from('GIF89a')), undefined);
  assert.equal(sniffImage(Buffer.alloc(0)), undefined);
});
