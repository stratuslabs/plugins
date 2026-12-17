import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  createOpenAIAskTool,
  createPlugin,
  DEFAULTS,
  MAX_IMAGE_BYTES,
  MAX_IMAGES,
  RESPONSES_ENDPOINT,
  sniffImage,
} from '../index.js';

const KEY = 'sk-test-key-not-real';

// Only the first bytes decide what an image is (sniffImage); the bytes after
// them are never decoded here, so a test image is its signature plus filler.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png body')]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg body')]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x10, 0, 0, 0]), Buffer.from('WEBPVP8 body')]);
const GIF = Buffer.from('GIF89a gif body');

const ava = { id: 's-1', agent: { id: 'ava', name: 'Ava' } };
const bob = { id: 's-2', agent: { id: 'bob', name: 'Bob' } };

const tempDir = (name) => realpathSync(mkdtempSync(path.join(os.tmpdir(), `openai-ask-${name}-`)));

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

/** A Responses API answer the way OpenAI sends it: a reasoning item, then the message. */
const responseBody = (text, extra = {}) => ({
  id: 'resp_test',
  object: 'response',
  status: 'completed',
  model: 'gpt-6.3-astra',
  output: [
    { type: 'reasoning', id: 'rs_test', summary: [] },
    {
      type: 'message',
      id: 'msg_test',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }],
    },
  ],
  usage: { input_tokens: 812, output_tokens: 240, output_tokens_details: { reasoning_tokens: 180 }, total_tokens: 1052 },
  ...extra,
});

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json', ...headers },
});

const answer = (text, extra) => json(200, responseBody(text, extra));
const errorAnswer = (status, error, headers) => json(status, { error }, headers);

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

const setUp = ({ config = {}, keys = { ava: KEY, bob: 'sk-bob' }, answers = [() => answer('Tighten the headline spacing.')], credentials, workspaces, ...options } = {}) => {
  const base = tempDir('agents');
  const fake = fakeFetch(...answers);
  const logs = [];
  const tool = createOpenAIAskTool(config, {
    workspaces: workspaces === undefined ? workspacesUnder(base) : workspaces ?? undefined,
    credentials: credentials === undefined ? credentialsOf(keys) : credentials ?? undefined,
    log: (line) => logs.push(line),
    fetch: fake.fetch,
    ...options,
  });
  const workspace = (agent = 'ava') => {
    const dir = path.join(base, agent, 'workspace');
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  return { base, tool, workspace, calls: fake.calls, logs };
};

const put = (dir, name, bytes) => {
  const file = path.join(dir, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, bytes);
  return file;
};

const hashOf = (agentId) => createHash('sha256').update(`stratus-agent:${agentId}`).digest('hex');

test('setup registers openai.ask: safe, not read-only, prompt required, images a list of paths', () => {
  const registered = [];
  createPlugin().setup({ tools: { register: (tool) => registered.push(tool) } });
  assert.equal(registered.length, 1);
  const [tool] = registered;
  assert.equal(tool.name, 'openai.ask');
  assert.equal(tool.risk, 'safe');
  assert.notEqual(tool.readOnly, true);
  assert.ok(tool.activity.length <= 40);
  assert.deepEqual(tool.parameters.required, ['prompt']);
  assert.equal(tool.parameters.properties.images.type, 'array');
  assert.equal(tool.parameters.properties.images.items.type, 'string');
  assert.equal(tool.parameters.properties.images.maxItems, MAX_IMAGES);
});

test('a text-only call sends the prompt to the Responses API with the defaults and returns the answer', async () => {
  const { tool, calls, logs } = setUp();
  const output = await tool.execute({ prompt: '  Critique this hero copy: "Ship faster."  ' }, ava, {});

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, RESPONSES_ENDPOINT);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.authorization, `Bearer ${KEY}`);
  assert.equal(calls[0].init.headers['content-type'], 'application/json');
  assert.deepEqual(calls[0].body, {
    model: DEFAULTS.model,
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'Critique this hero copy: "Ship faster."' }] }],
    // OpenAI keeps a response for 30 days unless told not to; nothing here
    // reads it back, so it is not kept.
    store: false,
    safety_identifier: hashOf('ava'),
  });
  assert.equal(DEFAULTS.model, 'gpt-6.3-astra');

  assert.deepEqual(output, {
    text: 'Tighten the headline spacing.',
    model: 'gpt-6.3-astra',
    images: 0,
    usage: { inputTokens: 812, outputTokens: 240, reasoningTokens: 180 },
  });

  // That a call was made, for whom and how big. Never the prompt or the answer.
  assert.equal(logs.length, 1);
  assert.match(logs[0], /openai\.ask for ava: gpt-6\.3-astra, 0 images, completed, 812 in \/ 240 out/);
  assert.doesNotMatch(logs.join('\n'), /Ship faster|headline/);
});

test('images from the workspace go with the prompt as data URLs, in the order given', async () => {
  const { tool, workspace, calls } = setUp();
  const dir = workspace();
  put(dir, 'renders/hero.png', PNG);
  const absolute = put(dir, 'renders/photo.jpg', JPEG);
  put(dir, 'a.webp', WEBP);
  put(dir, 'b.gif', GIF);

  const output = await tool.execute({ prompt: 'Which layout reads better?', images: ['renders/hero.png', absolute, 'a.webp', './b.gif'] }, ava, {});

  assert.equal(output.images, 4);
  const [message] = calls[0].body.input;
  assert.deepEqual(message.content, [
    { type: 'input_text', text: 'Which layout reads better?' },
    { type: 'input_image', image_url: `data:image/png;base64,${PNG.toString('base64')}` },
    { type: 'input_image', image_url: `data:image/jpeg;base64,${JPEG.toString('base64')}` },
    { type: 'input_image', image_url: `data:image/webp;base64,${WEBP.toString('base64')}` },
    { type: 'input_image', image_url: `data:image/gif;base64,${GIF.toString('base64')}` },
  ]);
});

test('sniffImage knows PNG, JPEG, WebP and GIF by their bytes and nothing else', () => {
  assert.deepEqual(sniffImage(PNG), { mediaType: 'image/png' });
  assert.deepEqual(sniffImage(JPEG), { mediaType: 'image/jpeg' });
  assert.deepEqual(sniffImage(WEBP), { mediaType: 'image/webp' });
  assert.deepEqual(sniffImage(GIF), { mediaType: 'image/gif' });
  assert.deepEqual(sniffImage(Buffer.from('GIF87a old')), { mediaType: 'image/gif' });
  assert.equal(sniffImage(Buffer.from('%PDF-1.7')), undefined);
  assert.equal(sniffImage(Buffer.from('RIFF....WAVE')), undefined);
  assert.equal(sniffImage(Buffer.alloc(0)), undefined);
});

test('an image outside the workspace is refused before anything is sent or counted', async () => {
  const { tool, workspace, calls, base } = setUp({ config: { maxCallsPerDay: 1 } });
  const dir = workspace();
  const outside = put(base, 'elsewhere/secret.png', PNG);
  symlinkSync(outside, path.join(dir, 'link.png'));
  symlinkSync(path.dirname(outside), path.join(dir, 'linkdir'));

  for (const requested of [outside, '../../elsewhere/secret.png', 'link.png', 'linkdir/secret.png', '/etc/hosts']) {
    await assert.rejects(
      tool.execute({ prompt: 'Look', images: [requested] }, ava, {}),
      (error) => {
        assert.match(error.message, /outside this agent's workspace/);
        assert.ok(error.message.includes(requested), error.message);
        return true;
      },
      requested,
    );
  }
  assert.equal(calls.length, 0);
  // Nothing was spent, so the day's one call is still there.
  await tool.execute({ prompt: 'Still allowed' }, ava, {});
  assert.equal(calls.length, 1);
});

test('a path Stratus protects is refused inside the workspace too, by name and by hard link, through the plugin\'s own setup', async () => {
  const base = tempDir('protected');
  const workspace = path.join(base, 'ava', 'workspace');
  put(workspace, 'keep/plan.png', PNG);
  put(workspace, 'ok.png', PNG);
  // A protected file outside the workspace, and a hard link to it inside:
  // a different name for the same bytes, which only the inode check catches.
  const guardedFile = put(base, 'home/secret.png', PNG);
  linkSync(guardedFile, path.join(workspace, 'alias.png'));

  const fake = fakeFetch(() => answer('ok'));
  const registered = [];
  // setup has no fetch seam: it takes the global one when the tool is made,
  // so a fake stands in for it there and nothing reaches the network.
  const realFetch = globalThis.fetch;
  globalThis.fetch = fake.fetch;
  try {
    createPlugin({}).setup({
      tools: { register: (tool) => registered.push(tool) },
      workspaces: workspacesUnder(base),
      credentials: credentialsOf({ ava: KEY }),
      protectedPaths: { all: async () => [path.join(workspace, 'keep'), guardedFile], exempt: async () => [] },
      log: () => {},
    });
  } finally {
    globalThis.fetch = realFetch;
  }
  const [tool] = registered;
  for (const [requested, named] of [['keep/plan.png', path.join(workspace, 'keep')], ['alias.png', guardedFile]]) {
    await assert.rejects(tool.execute({ prompt: 'x', images: [requested] }, ava, {}), (error) => {
      assert.match(error.message, /which Stratus keeps from every agent/);
      assert.ok(error.message.includes(named), error.message);
      return true;
    }, requested);
  }
  assert.equal(fake.calls.length, 0);

  const direct = createOpenAIAskTool({}, {
    workspaces: workspacesUnder(base),
    credentials: credentialsOf({ ava: KEY }),
    protectedPaths: { all: async () => [path.join(workspace, 'keep')], exempt: async () => [] },
    fetch: fake.fetch,
  });
  await assert.rejects(direct.execute({ prompt: 'x', images: ['ok.png', 'keep/plan.png'] }, ava, {}), /which Stratus keeps from every agent/);
  assert.equal(fake.calls.length, 0);
  await direct.execute({ prompt: 'x', images: ['ok.png'] }, ava, {});
  assert.equal(fake.calls.length, 1);
});

test('only a real image file in the workspace is sent: a missing path, a folder, another kind of file and an oversized image are refused', async () => {
  const { tool, workspace, calls } = setUp();
  const dir = workspace();
  put(dir, 'notes.txt', 'not an image');
  put(dir, 'doc.pdf', '%PDF-1.7 something');
  mkdirSync(path.join(dir, 'folder.png'));
  put(dir, 'huge.png', Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)]));

  const cases = [
    ['missing.png', /missing\.png doesn't exist in this agent's workspace/],
    ['folder.png', /folder\.png isn't a file/],
    ['notes.txt', /notes\.txt isn't a PNG, JPEG, WebP or GIF image/],
    ['doc.pdf', /doc\.pdf isn't a PNG, JPEG, WebP or GIF image/],
    ['huge.png', new RegExp(`huge\\.png is ${PNG.length + MAX_IMAGE_BYTES} bytes; openai\\.ask sends images up to ${MAX_IMAGE_BYTES} bytes`)],
  ];
  for (const [requested, said] of cases) {
    await assert.rejects(tool.execute({ prompt: 'Look', images: [requested] }, ava, {}), said, requested);
  }
  assert.equal(calls.length, 0);
});

test('the images list is checked: not a list, a non-path entry, too many', async () => {
  const { tool, workspace, calls } = setUp();
  const dir = workspace();
  put(dir, 'a.png', PNG);
  await assert.rejects(tool.execute({ prompt: 'x', images: 'a.png' }, ava, {}), /"images" is a list of paths/);
  await assert.rejects(tool.execute({ prompt: 'x', images: ['a.png', 7] }, ava, {}), /each entry in "images" is a path/);
  await assert.rejects(tool.execute({ prompt: 'x', images: ['a.png', '  '] }, ava, {}), /each entry in "images" is a path/);
  await assert.rejects(
    tool.execute({ prompt: 'x', images: Array.from({ length: MAX_IMAGES + 1 }, () => 'a.png') }, ava, {}),
    new RegExp(`at most ${MAX_IMAGES} images`),
  );
  await assert.rejects(tool.execute({ prompt: '   ' }, ava, {}), /openai\.ask needs "prompt"/);
  assert.equal(calls.length, 0);
});

test('images need a workspace; a text-only call does not', async () => {
  const { tool, calls } = setUp({ workspaces: null });
  await assert.rejects(tool.execute({ prompt: 'x', images: ['a.png'] }, ava, {}), /gives agents no workspace/);
  assert.equal(calls.length, 0);
  await tool.execute({ prompt: 'x' }, ava, {});
  assert.equal(calls.length, 1);

  const fresh = setUp();
  await assert.rejects(fresh.tool.execute({ prompt: 'x', images: ['a.png'] }, ava, {}), /workspace doesn't exist yet/);
  assert.equal(fresh.calls.length, 0);
});

test('each agent uses its own stored key; a missing or empty key fails the call before any request', async () => {
  const { tool, calls } = setUp({ keys: { ava: KEY, bob: '  sk-bob  ', cy: '   ' } });
  await tool.execute({ prompt: 'x' }, bob, {});
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-bob');
  assert.equal(calls[0].body.safety_identifier, hashOf('bob'));

  for (const id of ['cy', 'dee']) {
    await assert.rejects(
      tool.execute({ prompt: 'x' }, { id: 's-3', agent: { id } }, {}),
      /openai\.apiKey is empty for this agent\. Store an OpenAI API key with `stratus credential set openai\.apiKey`/,
    );
  }
  assert.equal(calls.length, 1);

  const none = setUp({ credentials: null });
  await assert.rejects(none.tool.execute({ prompt: 'x' }, ava, {}), /No credential store is configured/);
  assert.equal(none.calls.length, 0);
});

test('settings: effort and an output cap are sent when set, an agent\'s own entry wins, and a bad value fails before any request', async () => {
  const { tool, calls } = setUp({
    config: { model: 'gpt-6.3-astra-mini', reasoningEffort: 'high', maxOutputTokens: 4000, agents: { bob: { reasoningEffort: 'low', model: 'gpt-6-astra' } } },
  });
  await tool.execute({ prompt: 'x' }, ava, {});
  await tool.execute({ prompt: 'x' }, bob, {});
  assert.equal(calls[0].body.model, 'gpt-6.3-astra-mini');
  assert.deepEqual(calls[0].body.reasoning, { effort: 'high' });
  assert.equal(calls[0].body.max_output_tokens, 4000);
  assert.equal(calls[1].body.model, 'gpt-6-astra');
  assert.deepEqual(calls[1].body.reasoning, { effort: 'low' });
  assert.equal(calls[1].body.max_output_tokens, 4000);

  for (const [config, named] of [
    [{ model: '  ' }, /\.model is empty/],
    [{ reasoningEffort: 'ultra' }, /\.reasoningEffort is "ultra"; it takes low, medium, high, xhigh, max/],
    [{ maxOutputTokens: 3 }, /\.maxOutputTokens has to be a whole number, 16 or more/],
    [{ maxCallsPerDay: -1 }, /\.maxCallsPerDay has to be a whole number, 0 or more/],
    [{ timeoutSeconds: 5 }, /\.timeoutSeconds has to be a whole number of seconds from 10 to 1800/],
  ]) {
    const bad = setUp({ config });
    await assert.rejects(bad.tool.execute({ prompt: 'x' }, ava, {}), named);
    assert.equal(bad.calls.length, 0);
  }
});

test('a daily limit per agent: counted before the request, never refunded, and 0 turns the tool off', async () => {
  const day = new Date('2026-12-16T10:00:00Z');
  let now = day;
  const { tool, calls } = setUp({
    config: { maxCallsPerDay: 2, agents: { bob: { maxCallsPerDay: 0 } } },
    answers: [errorAnswer(500, { message: 'boom', type: 'server_error' }), () => answer('ok')],
    now: () => now,
  });
  await assert.rejects(tool.execute({ prompt: 'x' }, ava, {}), /server error/);
  await tool.execute({ prompt: 'x' }, ava, {});
  await assert.rejects(tool.execute({ prompt: 'x' }, ava, {}), /Agent ava has used its 2 openai\.ask calls for today \(UTC\)/);
  await assert.rejects(tool.execute({ prompt: 'x' }, bob, {}), /Agent bob has used its 0 openai\.ask calls/);
  assert.equal(calls.length, 2);

  now = new Date('2026-12-17T00:00:01Z');
  await tool.execute({ prompt: 'x' }, ava, {});
  assert.equal(calls.length, 3);
});

test('OpenAI refusing the key says which credential to fix, and never repeats the key or its masked hint', async () => {
  // The second message is the shape api.openai.com really sends (checked
  // with a made-up key): the key's prefix, stars, and its last four characters.
  for (const message of [`Incorrect API key provided: ${KEY}.`, 'Incorrect API key provided: sk-test-*****************real. You can find your API key at https://platform.openai.com/account/api-keys.']) {
    const { tool } = setUp({
      answers: [errorAnswer(401, { message, type: 'invalid_request_error', code: 'invalid_api_key' })],
    });
    await assert.rejects(tool.execute({ prompt: 'x' }, ava, {}), (error) => {
      assert.match(error.message, /OpenAI refused the key in openai\.apiKey \(401\): Incorrect API key provided: \[the key\]/);
      assert.match(error.message, /stratus credential set openai\.apiKey/);
      assert.ok(!error.message.includes(KEY), error.message);
      assert.ok(!error.message.includes('real.'), error.message);
      assert.ok(!error.message.includes('sk-'), error.message);
      return true;
    });
  }
});

test('429: a rate limit says to wait (and how long, when OpenAI says), an empty account says retrying won\'t help', async () => {
  const limited = setUp({
    answers: [errorAnswer(429, { message: 'Rate limit reached for requests', type: 'requests', code: 'rate_limit_exceeded' }, { 'retry-after': '20' })],
  });
  await assert.rejects(limited.tool.execute({ prompt: 'x' }, ava, {}), (error) => {
    assert.match(error.message, /OpenAI is rate-limiting this key \(429, rate_limit_exceeded\); it asks to wait 20 s/);
    assert.match(error.message, /Rate limit reached for requests/);
    return true;
  });

  const broke = setUp({
    answers: [errorAnswer(429, { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota', code: 'insufficient_quota' })],
  });
  await assert.rejects(broke.tool.execute({ prompt: 'x' }, ava, {}), (error) => {
    assert.match(error.message, /OpenAI says this account is out of credit \(insufficient_quota\)/);
    assert.match(error.message, /Retrying won't help/);
    return true;
  });
});

test('a model the account can\'t use says so and names the setting to change', async () => {
  for (const [status, error] of [
    [404, { message: 'The model `gpt-6.3-astra` does not exist or you do not have access to it.', type: 'invalid_request_error', code: 'model_not_found' }],
    [403, { message: 'Your organization must be verified to use the model `gpt-6.3-astra`.', type: 'invalid_request_error', code: null }],
  ]) {
    const { tool } = setUp({ answers: [errorAnswer(status, error)] });
    await assert.rejects(tool.execute({ prompt: 'x' }, ava, {}), (thrown) => {
      assert.match(thrown.message, new RegExp(`This OpenAI account can't use gpt-6\\.3-astra \\(${status}`));
      assert.match(thrown.message, /Set "model" under plugins\["@stratusagent\/plugin-openai-ask"\]/);
      assert.ok(thrown.message.includes(error.message), thrown.message);
      return true;
    });
  }
});

test('other errors pass OpenAI\'s own message on; a server error says to try again', async () => {
  const bad = setUp({ answers: [errorAnswer(400, { message: 'Invalid image data.', type: 'invalid_request_error', code: 'invalid_image' })] });
  await assert.rejects(bad.tool.execute({ prompt: 'x' }, ava, {}), /OpenAI answered 400 \(invalid_image\): Invalid image data\./);

  const down = setUp({ answers: [new Response('<html>Bad gateway</html>', { status: 502 })] });
  await assert.rejects(down.tool.execute({ prompt: 'x' }, ava, {}), /OpenAI had a server error \(502\).*Try again in a moment/);
});

test('an answer cut short by the output cap comes back marked; one with no text at all says to raise the cap', async () => {
  const partial = setUp({
    answers: [() => answer('First half of the critique', { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } })],
  });
  const output = await partial.tool.execute({ prompt: 'x' }, ava, {});
  assert.equal(output.text, 'First half of the critique');
  assert.equal(output.incomplete, 'max_output_tokens');

  const empty = setUp({
    answers: [() => json(200, {
      id: 'resp_x', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, model: 'gpt-6.3-astra',
      output: [{ type: 'reasoning', id: 'rs', summary: [] }],
      usage: { input_tokens: 10, output_tokens: 4000, output_tokens_details: { reasoning_tokens: 4000 } },
    })],
  });
  await assert.rejects(empty.tool.execute({ prompt: 'x' }, ava, {}), /stopped before it wrote any text \(max_output_tokens\).*raise maxOutputTokens/s);
});

test('a refusal, a failed response and an answer with no text are errors the agent can read', async () => {
  const refused = setUp({
    answers: [() => json(200, responseBody('', {
      output: [{ type: 'message', id: 'm', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: 'I can\'t help with that.' }] }],
    }))],
  });
  await assert.rejects(refused.tool.execute({ prompt: 'x' }, ava, {}), /gpt-6\.3-astra declined to answer: I can't help with that\./);

  const failed = setUp({
    answers: [() => json(200, { id: 'r', status: 'failed', error: { code: 'server_error', message: 'The model failed.' }, output: [] })],
  });
  await assert.rejects(failed.tool.execute({ prompt: 'x' }, ava, {}), /OpenAI could not finish the answer \(server_error\): The model failed\./);

  const notJson = setUp({ answers: [() => new Response('not json', { status: 200 })] });
  await assert.rejects(notJson.tool.execute({ prompt: 'x' }, ava, {}), /OpenAI answered 200 with something that is not JSON/);

  const noText = setUp({ answers: [() => json(200, { id: 'r', status: 'completed', output: [] })] });
  await assert.rejects(noText.tool.execute({ prompt: 'x' }, ava, {}), /OpenAI answered without any text/);
});

test('when the model labels its messages, only the final answer comes back', async () => {
  const { tool } = setUp({
    answers: [() => json(200, responseBody('', {
      output: [
        { type: 'message', id: 'm1', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'Looking at the grid first.' }] },
        { type: 'message', id: 'm2', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Part one.' }, { type: 'output_text', text: 'Part two.' }] },
      ],
    }))],
  });
  const output = await tool.execute({ prompt: 'x' }, ava, {});
  assert.equal(output.text, 'Part one.\n\nPart two.');
});

test('an answer bigger than the cap is not read', async () => {
  const { tool } = setUp({ maxBytes: 100, answers: [() => answer('x'.repeat(500))] });
  await assert.rejects(tool.execute({ prompt: 'x' }, ava, {}), /larger than 100 bytes/);
});

test('cancelling the turn stops the request with the turn\'s own reason', async () => {
  const controller = new AbortController();
  let sent;
  const inFlight = new Promise((resolve) => { sent = resolve; });
  const { tool } = setUp({
    answers: [(url, init) => new Promise((resolve, reject) => {
      // A transport's own abort error, not the turn's reason: the tool has
      // to hand the turn's reason on itself.
      init.signal.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')), { once: true });
      sent();
    })],
  });
  const pending = tool.execute({ prompt: 'x' }, ava, { signal: controller.signal });
  await inFlight;
  const reason = new Error('Turn cancelled by the user.');
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
});

/** A local stand-in for api.openai.com, so the real fetch, headers and timeout run. */
const fakeOpenAI = async (handler) => {
  const requests = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      requests.push({ method: request.method, url: request.url, headers: request.headers, body: JSON.parse(body) });
      handler(request, response);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    endpoint: `http://127.0.0.1:${port}/v1/responses`,
    requests,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
};

test('over real HTTP: the request reaches the API with the key and an image, and the answer comes back', async () => {
  const api = await fakeOpenAI((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(responseBody('The CTA is too low on the page.')));
  });
  try {
    const { tool, workspace } = setUp({ fetch: globalThis.fetch, endpoint: api.endpoint });
    put(workspace(), 'render.png', PNG);
    const output = await tool.execute({ prompt: 'Critique this render.', images: ['render.png'] }, ava, {});
    assert.equal(output.text, 'The CTA is too low on the page.');
    assert.equal(api.requests.length, 1);
    assert.equal(api.requests[0].method, 'POST');
    assert.equal(api.requests[0].url, '/v1/responses');
    assert.equal(api.requests[0].headers.authorization, `Bearer ${KEY}`);
    assert.equal(api.requests[0].body.input[0].content[1].image_url, `data:image/png;base64,${PNG.toString('base64')}`);
  } finally {
    await api.close();
  }
});

test('over real HTTP: an API that never answers fails at the timeout, naming the setting', async () => {
  const api = await fakeOpenAI(() => {});
  try {
    const { tool } = setUp({ fetch: globalThis.fetch, endpoint: api.endpoint, timeoutMs: 200, config: { timeoutSeconds: 60 } });
    await assert.rejects(tool.execute({ prompt: 'x' }, ava, {}), /OpenAI did not answer within 60 s\. Try again, or raise timeoutSeconds/);
  } finally {
    await api.close();
  }
});
