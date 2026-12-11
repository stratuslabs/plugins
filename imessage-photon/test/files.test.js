import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { filePathsOf } from '@stratusagent/core';

import { createPlugin } from '../index.js';
import { createPhotonAdapter } from '../lib/adapter.js';
import { parsePhotonConfig } from '../lib/config.js';
import { createSendFileTool, SEND_FILE_TOOL } from '../lib/send-file.js';
import { createFakePhoton, fakeTokenFetch } from './fake-photon.js';

const PROJECT = '0b5c2a52-7a7e-4c1f-9b3e-2f1d6e8a9c10';
const APPROVER = '+15551234821';
const PRINCIPAL = 'ava@example.com';
const STRANGER = '+15550009999';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const pause = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (check, ms = 3000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) {
      return;
    }
    await pause();
  }
  assert.fail('timed out waiting');
};

const tempDir = (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'imessage-photon-files-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/**
 * A gateway whose turns can carry tool results naming files, the way a
 * tool's `{ file }` / `{ files }` output lands in the transcript: an
 * assistant message with the call, then the tool message with the result,
 * stamped when it was recorded. A repeat of a finished key gets the same
 * session back, as the real gateway does after a restart.
 */
const fakeGateway = (reply = () => ({ text: 'Here it is.' })) => {
  const dispatched = [];
  const finished = new Map();
  const listeners = new Set();
  const emit = (event) => {
    for (const listener of listeners) {
      listener(event);
    }
  };
  return {
    dispatched,
    bus: { subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); } },
    agents: () => [{ id: 'ava', name: 'Ava' }],
    resolveApproval: () => false,
    dispatch: async (input) => {
      dispatched.push(input);
      if (finished.has(input.idempotencyKey)) {
        input.onRepeat?.('finished');
        return finished.get(input.idempotencyKey);
      }
      const outcome = await reply(input, emit);
      const at = () => new Date().toISOString();
      const messages = [{ role: 'user', content: input.userMessage, idempotencyKey: input.idempotencyKey, createdAt: at() }];
      if (outcome.before !== undefined) {
        messages.push({ role: 'assistant', content: outcome.before, createdAt: at() });
      }
      if (outcome.files) {
        messages.push({ role: 'assistant', content: '', toolCalls: [{ id: 'call-1', toolName: 'chart.make', input: {} }], createdAt: at() });
        messages.push({ role: 'tool', content: '', toolResult: { callId: 'call-1', ok: true, output: { files: outcome.files } }, createdAt: at() });
      }
      if (outcome.text !== undefined) {
        messages.push({ role: 'assistant', content: outcome.text, createdAt: at() });
      }
      const session = { id: input.sessionId, status: 'completed', messages };
      finished.set(input.idempotencyKey, session);
      return session;
    },
  };
};

const CONFIG = { approvers: [APPROVER], principals: [APPROVER, PRINCIPAL] };

const setup = async (t, { photon = createFakePhoton(), gateway = fakeGateway(), directory, config = CONFIG } = {}) => {
  const dir = directory ?? tempDir(t);
  const logs = [];
  const adapter = createPhotonAdapter({
    config: parsePhotonConfig(config, { withSecrets: ['ava'] }),
    secrets: { ava: { projectId: PROJECT, projectSecret: 'shh-secret' } },
    stateDirectory: path.join(dir, 'state'),
    connect: async () => photon.client,
    fetch: fakeTokenFetch().fetch,
    log: (line) => logs.push(line),
    warn: (line) => logs.push(`WARN ${line}`),
    sendRetryMs: [1],
    startRetryMs: [5],
    retryMs: [5],
  });
  await adapter.start(gateway);
  let stopped = false;
  const stop = async () => {
    if (!stopped) {
      stopped = true;
      await adapter.stop();
    }
  };
  t.after(stop);
  await waitFor(() => photon.liveCount() > 0 && adapter.status().ava?.[0]?.cursor !== undefined);
  return { adapter, photon, gateway, logs, dir, stop };
};

const texts = (photon) => photon.sent.filter((entry) => entry.text !== undefined);
const files = (photon) => photon.sent.filter((entry) => entry.fileName !== undefined);

test('a file a tool made in the turn is uploaded and sent in the chat before the answer, under its own id', async (t) => {
  const dir = tempDir(t);
  const chart = path.join(dir, 'chart.png');
  writeFileSync(chart, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  const { photon } = await setup(t, { gateway: fakeGateway(() => ({ text: 'Here it is.', files: [chart] })) });
  photon.receive({ from: APPROVER, text: 'make me a chart' });
  await waitFor(() => photon.sent.length === 2);
  assert.equal(photon.sent[0].fileName, 'chart.png');
  assert.equal(photon.sent[0].chat, `any;-;${APPROVER}`);
  assert.deepEqual([...photon.sent[0].data], [0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  assert.match(photon.sent[0].clientMessageId, UUID);
  assert.equal(photon.sent[1].text, 'Here it is.');
  assert.notEqual(photon.sent[0].clientMessageId, photon.sent[1].clientMessageId);
  assert.deepEqual(photon.uploads.map((entry) => entry.fileName), ['chart.png']);
});

test('what the agent said before the tool call goes out as the tool starts, then the file the tool made, then the answer', async (t) => {
  const dir = tempDir(t);
  const chart = path.join(dir, 'chart.png');
  writeFileSync(chart, Buffer.from([1, 2, 3]));
  let finishTool;
  const toolDone = new Promise((resolve) => {
    finishTool = resolve;
  });
  const call = { id: 'call-1', toolName: 'chart.make', input: {} };
  const gateway = fakeGateway(async (input, emit) => {
    emit({ type: 'provider.response', sessionId: input.sessionId, parts: [{ type: 'text', text: 'Making the chart.' }, { type: 'tool-call', call }] });
    emit({ type: 'tool.called', sessionId: input.sessionId, call });
    await toolDone;
    return { before: 'Making the chart.', text: 'Here it is.', files: [chart] };
  });
  const { photon } = await setup(t, { gateway });
  photon.receive({ from: APPROVER, text: 'make me a chart' });
  await waitFor(() => texts(photon).length === 1);
  assert.equal(texts(photon)[0].text, 'Making the chart.');
  assert.equal(files(photon).length, 0);
  finishTool();
  await waitFor(() => photon.sent.length === 3);
  await pause(30);
  assert.deepEqual(photon.sent.map((entry) => entry.fileName ?? entry.text), ['Making the chart.', 'chart.png', 'Here it is.']);
});

test('a turn that made a file and said nothing still sends the file', async (t) => {
  const dir = tempDir(t);
  const chart = path.join(dir, 'chart.png');
  writeFileSync(chart, 'png');
  const { photon, adapter } = await setup(t, { gateway: fakeGateway(() => ({ files: [chart] })) });
  photon.receive({ from: APPROVER, text: 'just the chart' });
  await waitFor(() => photon.sent.length === 1);
  await waitFor(() => adapter.status().ava[0].cursor === 1);
  assert.equal(photon.sent[0].fileName, 'chart.png');
});

test('an upload Photon refuses is reported in the chat, and the answer still goes out', async (t) => {
  const dir = tempDir(t);
  const chart = path.join(dir, 'chart.png');
  writeFileSync(chart, 'png');
  const { photon, logs, adapter } = await setup(t, { gateway: fakeGateway(() => ({ text: 'Here it is.', files: [chart] })) });
  photon.failUploads(() => true);
  photon.receive({ from: APPROVER, text: 'make me a chart' });
  await waitFor(() => photon.sent.length === 2);
  assert.equal(files(photon).length, 0);
  assert.equal(photon.sent[0].text, 'Here it is.');
  assert.match(photon.sent[1].text, /^I couldn't send chart\.png: Photon refused the upload: test/);
  assert.ok(logs.some((line) => line.startsWith('WARN imessage-photon: ava could not send chart.png: Photon refused the upload: test')));
  await waitFor(() => adapter.status().ava[0].cursor === 1);
  assert.deepEqual(adapter.status().ava[0].kept, []);
});

test('a file that is gone, or is a link, is not sent, and the person is told why', async (t) => {
  const dir = tempDir(t);
  const outside = path.join(dir, 'outside.txt');
  writeFileSync(outside, 'secret');
  const link = path.join(dir, 'link.png');
  symlinkSync(outside, link);
  const gone = path.join(dir, 'gone.png');
  const { photon } = await setup(t, { gateway: fakeGateway(() => ({ text: 'Done.', files: [gone, link] })) });
  photon.receive({ from: APPROVER, text: 'send them' });
  await waitFor(() => photon.sent.length === 2);
  assert.equal(photon.uploads.length, 0);
  assert.equal(photon.sent[0].text, 'Done.');
  assert.match(photon.sent[1].text, /gone\.png: it isn't there any more/);
  assert.match(photon.sent[1].text, /link\.png: it is a link/);
});

test('a restart does not send the file twice: the replay reuses its id and Photon keeps one copy', async (t) => {
  const dir = tempDir(t);
  const chart = path.join(dir, 'chart.png');
  writeFileSync(chart, 'png');
  const photon = createFakePhoton();
  const gateway = fakeGateway(() => ({ text: 'Here it is.', files: [chart] }));
  const first = await setup(t, { photon, gateway, directory: dir });
  // The file goes out; the answer after it doesn't, so the text is kept
  // and read again at the next start.
  photon.failSends(() => true);
  photon.receive({ from: APPROVER, text: 'make me a chart' });
  await waitFor(() => first.logs.some((line) => line.includes('could not send its answer')));
  assert.equal(files(photon).length, 1);
  assert.deepEqual(first.adapter.status().ava[0].kept, [1]);
  await first.stop();

  photon.failSends(() => false);
  const second = await setup(t, { photon, gateway, directory: dir });
  await waitFor(() => texts(photon).length === 1);
  await waitFor(() => second.adapter.status().ava[0].cursor === 1);
  assert.equal(gateway.dispatched.length, 2, 'the second delivery found the finished turn');
  assert.equal(photon.attachmentSends.length, 2);
  assert.equal(photon.attachmentSends[0].clientMessageId, photon.attachmentSends[1].clientMessageId);
  assert.equal(files(photon).length, 1, 'Photon dropped the repeat');
  assert.deepEqual(texts(photon).map((entry) => entry.text), ['Here it is.']);
});

test('a file changed after the turn that made it is not sent on the replay, since it may be another file now', async (t) => {
  const dir = tempDir(t);
  const chart = path.join(dir, 'chart.png');
  writeFileSync(chart, 'first chart');
  const photon = createFakePhoton();
  const gateway = fakeGateway(() => ({ text: 'Here it is.', files: [chart] }));
  const first = await setup(t, { photon, gateway, directory: dir });
  photon.failAttachments(() => true);
  photon.failSends(() => true);
  photon.receive({ from: APPROVER, text: 'make me a chart' });
  await waitFor(() => first.logs.some((line) => line.includes('could not send its answer')));
  await first.stop();

  await pause(5);
  writeFileSync(chart, 'a later turn wrote this');
  photon.failAttachments(() => false);
  photon.failSends(() => false);
  await setup(t, { photon, gateway, directory: dir });
  await waitFor(() => texts(photon).length === 2);
  assert.equal(files(photon).length, 0);
  assert.equal(texts(photon)[0].text, 'Here it is.');
  assert.match(texts(photon)[1].text, /chart\.png: it was changed after the turn that made it/);
});

/** A session for the tool, from a turn that is not on iMessage (a phone call, say). */
const callSession = ({ callId = 'toolu_1', metadata = { channel: 'vapi' } } = {}) => ({
  id: 'vapi:ava:call-1',
  agent: { id: 'ava' },
  metadata,
  messages: [
    { role: 'user', content: 'text me the draft' },
    { role: 'assistant', content: '', toolCalls: [{ id: callId, toolName: SEND_FILE_TOOL, input: {} }] },
  ],
});

const toolSetup = async (t, options = {}) => {
  const env = await setup(t, options);
  const workspace = path.join(env.dir, 'workspaces', 'ava');
  mkdirSync(path.join(workspace, 'out'), { recursive: true });
  const tool = createSendFileTool({
    getAdapter: () => env.adapter,
    workspaces: { forAgent: (agentId) => path.join(env.dir, 'workspaces', agentId) },
  });
  return { ...env, tool, workspace };
};

test('imessage.send_file texts a workspace file to a principal from a turn that is not on iMessage, once per call', async (t) => {
  const { tool, workspace, photon } = await toolSetup(t);
  writeFileSync(path.join(workspace, 'out', 'draft.png'), 'draft image');
  const result = await tool.execute({ path: 'out/draft.png', to: PRINCIPAL }, callSession(), { callId: 'toolu_1' });
  assert.equal(files(photon).length, 1);
  assert.equal(photon.sent[0].chat, `any;-;${PRINCIPAL}`);
  assert.equal(photon.sent[0].fileName, 'draft.png');
  assert.equal(String(photon.sent[0].data), 'draft image');
  assert.match(photon.sent[0].clientMessageId, UUID);
  assert.equal(result.sent, true);
  assert.equal(result.name, 'draft.png');
  // The result names no file, or the channel the turn is on would send it again.
  assert.deepEqual(filePathsOf({ ok: true, output: result }), []);

  // The same call run again (a recovery after a restart) reuses the id.
  await tool.execute({ path: 'out/draft.png', to: PRINCIPAL }, callSession(), { callId: 'toolu_1' });
  assert.equal(photon.attachmentSends.length, 2);
  assert.equal(photon.attachmentSends[0].clientMessageId, photon.attachmentSends[1].clientMessageId);
  assert.equal(files(photon).length, 1);

  // A different call is a different send.
  await tool.execute({ path: path.join(workspace, 'out', 'draft.png'), to: PRINCIPAL }, callSession({ callId: 'toolu_2' }), { callId: 'toolu_2' });
  assert.equal(files(photon).length, 2);
});

test('imessage.send_file refuses anyone who is not a principal, before reading anything', async (t) => {
  const { tool, workspace, photon } = await toolSetup(t, { config: { approvers: [APPROVER], principals: [PRINCIPAL] } });
  writeFileSync(path.join(workspace, 'out', 'draft.png'), 'draft image');
  await assert.rejects(tool.execute({ path: 'out/draft.png', to: STRANGER }, callSession(), { callId: 'toolu_1' }), /only sends files to its principals/);
  // An approver who isn't a principal isn't someone the agent sends files to either.
  await assert.rejects(tool.execute({ path: 'out/draft.png', to: APPROVER }, callSession(), { callId: 'toolu_1' }), /only sends files to its principals/);
  await assert.rejects(tool.execute({ path: 'out/draft.png', to: 'not a handle' }, callSession(), { callId: 'toolu_1' }), /is not an iMessage handle/);
  assert.equal(photon.uploads.length, 0);
});

test('imessage.send_file takes a principal by name', async (t) => {
  const { tool, workspace, photon } = await toolSetup(t, { config: { approvers: [APPROVER], principals: [APPROVER, { name: 'Ava', handle: PRINCIPAL }] } });
  writeFileSync(path.join(workspace, 'out', 'draft.png'), 'draft image');
  await tool.execute({ path: 'out/draft.png', to: 'AVA' }, callSession(), { callId: 'toolu_1' });
  assert.equal(photon.sent[0].chat, `any;-;${PRINCIPAL}`);
  await assert.rejects(tool.execute({ path: 'out/draft.png', to: 'Bob' }, callSession(), { callId: 'toolu_2' }), /is not an iMessage handle or the name of someone ava can text/);
});

test('imessage.send_file refuses a path outside the agent\'s workspace, including through a link', async (t) => {
  const { tool, workspace, dir, photon } = await toolSetup(t);
  const outside = path.join(dir, 'secret.txt');
  writeFileSync(outside, 'not the agent\'s');
  symlinkSync(outside, path.join(workspace, 'out', 'innocent.png'));
  for (const requested of ['../../secret.txt', outside, 'out/innocent.png']) {
    await assert.rejects(
      tool.execute({ path: requested, to: PRINCIPAL }, callSession(), { callId: 'toolu_1' }),
      /outside this agent's workspace/,
      requested,
    );
  }
  await assert.rejects(tool.execute({ path: 'out/missing.png', to: PRINCIPAL }, callSession(), { callId: 'toolu_1' }), /doesn't exist/);
  await assert.rejects(tool.execute({ path: 'out', to: PRINCIPAL }, callSession(), { callId: 'toolu_1' }), /is not a regular file/);
  assert.equal(photon.uploads.length, 0);
});

test('imessage.send_file says the file didn\'t go out when Photon refuses the upload', async (t) => {
  const { tool, workspace, photon } = await toolSetup(t);
  writeFileSync(path.join(workspace, 'out', 'draft.png'), 'draft image');
  photon.failUploads(() => true);
  await assert.rejects(
    tool.execute({ path: 'out/draft.png', to: PRINCIPAL }, callSession(), { callId: 'toolu_1' }),
    /draft\.png didn't go out: Photon refused the upload: test/,
  );
  assert.equal(files(photon).length, 0);
});

test('imessage.send_file sends to the person the iMessage conversation is with when no one is named, and asks otherwise', async (t) => {
  const { tool, workspace, photon } = await toolSetup(t);
  writeFileSync(path.join(workspace, 'out', 'draft.png'), 'draft image');
  await tool.execute({ path: 'out/draft.png' }, callSession({ metadata: { channel: 'imessage-photon', photonTo: PRINCIPAL } }), { callId: 'toolu_1' });
  assert.equal(photon.sent[0].chat, `any;-;${PRINCIPAL}`);
  // Two principals and a phone call: whom to send it to has to be said.
  await assert.rejects(tool.execute({ path: 'out/draft.png' }, callSession({ callId: 'toolu_2' }), { callId: 'toolu_2' }), /Say who to send it to/);
});

test('imessage.send_file defaults to the only principal', async (t) => {
  const { tool, workspace, photon } = await toolSetup(t, { config: { approvers: [APPROVER] } });
  writeFileSync(path.join(workspace, 'out', 'draft.png'), 'draft image');
  await tool.execute({ path: 'out/draft.png' }, callSession(), { callId: 'toolu_1' });
  assert.equal(photon.sent[0].chat, `any;-;${APPROVER}`);
});

test('the plugin registers imessage.send_file, imessage.tapback, imessage.sticker and imessage.effect as the manifest declares them', async (t) => {
  const dir = tempDir(t);
  const tools = [];
  const plugin = createPlugin({ approvers: [APPROVER] }, { connect: async () => createFakePhoton().client, fetch: fakeTokenFetch().fetch });
  await plugin.setup({
    channels: {
      transportSecrets: async () => ({ ava: { projectId: PROJECT, projectSecret: 's' } }),
      register: () => {},
    },
    tools: { register: (tool) => tools.push(tool) },
    workspaces: { forAgent: (agentId) => path.join(dir, agentId) },
    stateDirectory: { prepare: () => dir },
  });
  const registered = tools.map((tool) => ({ name: tool.name, risk: tool.risk }));
  assert.deepEqual(registered, [
    { name: SEND_FILE_TOOL, risk: 'safe' },
    { name: 'imessage.tapback', risk: 'safe' },
    { name: 'imessage.sticker', risk: 'safe' },
    { name: 'imessage.effect', risk: 'safe' },
  ]);
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.stratus.contributes.tools, registered);
});
