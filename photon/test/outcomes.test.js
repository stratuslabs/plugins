import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createPhotonAdapter } from '../lib/adapter.js';
import { parsePhotonConfig } from '../lib/config.js';
import { createFakePhoton, PROJECT_ID, spaceOf } from './fake-photon.js';

// Turns the runtime starts on a conversation here, which no text here
// started: the turn a background task's outcome starts, so an agent with
// a front writes the result up where the person asked for it.

const APPROVER = '+15551234821';
const PRINCIPAL = 'ava@example.com';
const SESSION = `photon:ava:${PRINCIPAL}`;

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

/**
 * A gateway that names the turn running on each session the way core's
 * does (`activeTurnId`: the dispatch's turnId while its turn runs, nothing
 * for a turn the runtime started) and answers `sessionRouting` with the
 * reply of the session's latest turn. `turn(input)` runs a dispatched
 * turn: it may emit events, and returns its messages.
 */
const fakeGateway = ({ turn = async (input) => [{ role: 'assistant', content: `echo: ${input.userMessage}` }] } = {}) => {
  const dispatched = [];
  const listeners = new Set();
  const active = new Map();
  const replies = new Map();
  const finished = new Map();
  const gateway = {
    dispatched,
    replies,
    finished,
    emit: (event) => {
      for (const listener of listeners) {
        listener(event);
      }
    },
    bus: { subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); } },
    agents: () => [{ id: 'ava', name: 'Ava' }],
    resolveApproval: () => false,
    activeTurnId: (sessionId) => active.get(sessionId),
    sessionRouting: async (sessionId) => ({ agentId: 'ava', metadata: { channel: 'photon' }, reply: replies.get(sessionId) }),
    dispatch: async (input) => {
      dispatched.push(input);
      if (finished.has(input.idempotencyKey)) {
        input.onRepeat?.('finished');
        return finished.get(input.idempotencyKey);
      }
      active.set(input.sessionId, input.turnId);
      try {
        const messages = await turn(input);
        const session = { id: input.sessionId, status: 'completed', messages: [{ role: 'user', content: input.userMessage, idempotencyKey: input.idempotencyKey }, ...messages] };
        const reply = messages.findLast((message) => message.role === 'assistant' && message.content.trim().length > 0)?.content;
        replies.set(input.sessionId, reply);
        // Inside the turn, as core's runner announces it.
        gateway.emit({ type: 'session.completed', sessionId: input.sessionId });
        finished.set(input.idempotencyKey, session);
        return session;
      } finally {
        active.delete(input.sessionId);
      }
    },
    /**
     * A turn nobody here named runs on `sessionId`: it says `before`, makes
     * `file` with a tool, and answers `after`.
     */
    runtimeTurn: async (sessionId, { before, file, after, failed = false }) => {
      if (before !== undefined) {
        gateway.emit({ type: 'provider.response', sessionId, parts: [{ type: 'text', text: before }, { type: 'tool-call', call: { id: 'c1', toolName: 'fs.write', input: {} } }] });
      }
      gateway.emit({ type: 'tool.called', sessionId, call: { id: 'c1', toolName: 'fs.write', input: {} } });
      gateway.emit({ type: 'tool.completed', sessionId, result: { callId: 'c1', ok: true, output: file === undefined ? 'ok' : { file } } });
      if (failed) {
        gateway.emit({ type: 'session.failed', sessionId, error: 'provider down' });
        return;
      }
      gateway.emit({ type: 'provider.response', sessionId, parts: [{ type: 'text', text: after }] });
      replies.set(sessionId, after);
      gateway.emit({ type: 'session.completed', sessionId });
    },
  };
  return gateway;
};

const setup = async (t, { photon = createFakePhoton(), gateway = fakeGateway() } = {}) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'photon-outcomes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logs = [];
  const adapter = createPhotonAdapter({
    config: parsePhotonConfig({ approvers: [APPROVER], principals: [APPROVER, PRINCIPAL] }, { withSecrets: ['ava'] }),
    secrets: { ava: { projectId: PROJECT_ID, apiKey: 'pho_sk_test' } },
    stateDirectory: path.join(dir, 'state'),
    connect: async () => photon.client,
    log: (line) => logs.push(line),
    warn: (line) => logs.push(`WARN ${line}`),
    sendRetryMs: [1],
    startRetryMs: [5],
    retryMs: [5],
    convertImage: null,
  });
  await adapter.start(gateway);
  t.after(() => adapter.stop());
  await waitFor(() => photon.liveCount() > 0 && adapter.status().ava?.[0]?.cursor !== undefined);
  return { adapter, photon, gateway, logs, dir };
};

const textsOf = (photon) => photon.sent.filter((entry) => entry.text !== undefined).map((entry) => entry.text);

test('a turn the runtime starts on a conversation here is texted there: its words before a tool, its files, then its answer', async (t) => {
  const { photon, gateway, dir } = await setup(t);
  photon.receive({ from: PRINCIPAL, text: 'make me a page' });
  await waitFor(() => photon.sent.length === 1);
  const page = path.join(dir, 'page.html');
  writeFileSync(page, '<p>hi</p>');
  await gateway.runtimeTurn(SESSION, { before: 'Your page is ready, sending it.', file: page, after: 'Here it is: https://gui.now/p/1' });
  await waitFor(() => photon.sent.length === 4);
  await pause(30);
  assert.deepEqual(photon.sent.map((entry) => entry.text ?? `file:${entry.fileName}`), [
    'echo: make me a page',
    'Your page is ready, sending it.',
    'file:page.html',
    'Here it is: https://gui.now/p/1',
  ]);
  assert.ok(photon.sent.every((entry) => entry.chat === spaceOf(PRINCIPAL)));
  assert.equal(new Set(photon.sent.map((entry) => entry.key)).size, 4);
});

test('a runtime turn that says the same words before a tool and after it texts them twice; words only before a tool, once', async (t) => {
  const { photon, gateway } = await setup(t);
  await gateway.runtimeTurn(SESSION, { before: 'Done.', after: 'Done.' });
  await waitFor(() => photon.sent.length === 2);
  // The last response said nothing: the turn's reply is the words before its tool.
  gateway.emit({ type: 'provider.response', sessionId: SESSION, parts: [{ type: 'text', text: 'Saved.' }, { type: 'tool-call', call: { id: 'c2', toolName: 'fs.write', input: {} } }] });
  gateway.emit({ type: 'tool.called', sessionId: SESSION, call: { id: 'c2', toolName: 'fs.write', input: {} } });
  gateway.emit({ type: 'tool.completed', sessionId: SESSION, result: { callId: 'c2', ok: true, output: 'ok' } });
  gateway.emit({ type: 'provider.response', sessionId: SESSION, parts: [] });
  gateway.replies.set(SESSION, 'Saved.');
  gateway.emit({ type: 'session.completed', sessionId: SESSION });
  await waitFor(() => photon.sent.length === 3);
  await pause(80);
  assert.deepEqual(textsOf(photon), ['Done.', 'Done.', 'Saved.']);
});

test('a runtime turn whose provider reports no responses is answered with the session\'s reply', async (t) => {
  const { photon, gateway } = await setup(t);
  gateway.replies.set(SESSION, 'Your report is ready.');
  gateway.emit({ type: 'session.completed', sessionId: SESSION });
  await waitFor(() => photon.sent.length === 1);
  assert.equal(photon.sent[0].text, 'Your report is ready.');
});

test('a runtime turn with no route yet still reaches the person, in a chat Photon opens', async (t) => {
  const { photon, gateway } = await setup(t);
  await gateway.runtimeTurn(SESSION, { after: 'Done: the report is in your inbox.' });
  await waitFor(() => photon.sent.length === 1);
  assert.equal(photon.sent[0].text, 'Done: the report is in your inbox.');
});

test('a task worker\'s turn, a sub-session of the conversation, is never texted', async (t) => {
  const { photon, gateway } = await setup(t);
  photon.receive({ from: PRINCIPAL, text: 'hi' });
  await waitFor(() => photon.sent.length === 1);
  await gateway.runtimeTurn(`${SESSION}:delegate:ava:1:task-1`, { before: 'Fetching.', after: 'Worker result.' });
  await gateway.runtimeTurn(`${SESSION}:subagent:1:1-abcd1234`, { before: 'Sub step.', after: 'Sub result.' });
  // Not a conversation here: another agent, or a handle that isn't one.
  await gateway.runtimeTurn(`photon:bob:${PRINCIPAL}`, { after: 'Not ava.' });
  await gateway.runtimeTurn('photon:ava:not-a-handle', { after: 'Nobody.' });
  await pause(80);
  assert.deepEqual(textsOf(photon), ['echo: hi']);
});

test('a turn another surface named is that surface\'s to show, not texted', async (t) => {
  const gateway = fakeGateway();
  const named = gateway.activeTurnId;
  gateway.activeTurnId = (sessionId) => named(sessionId) ?? 'dashboard-turn';
  const { photon } = await setup(t, { gateway });
  await gateway.runtimeTurn(SESSION, { before: 'Checking.', after: 'From the dashboard.' });
  await pause(80);
  assert.deepEqual(photon.sent, []);
});

test('without a host that names turns, nothing is guessed: only the turns texts start are texted', async (t) => {
  const gateway = fakeGateway();
  delete gateway.activeTurnId;
  const { photon } = await setup(t, { gateway });
  photon.receive({ from: PRINCIPAL, text: 'hi' });
  await waitFor(() => photon.sent.length === 1);
  await pause(30);
  await gateway.runtimeTurn(SESSION, { after: 'A notice.' });
  await pause(80);
  assert.deepEqual(textsOf(photon), ['echo: hi']);
});

test('a turn a text started is answered once, by its own reply, never again as a runtime turn', async (t) => {
  const gateway = fakeGateway({
    turn: async (input) => {
      gateway.emit({ type: 'provider.response', sessionId: input.sessionId, parts: [{ type: 'text', text: 'Looking.' }, { type: 'tool-call', call: { id: 'c1', toolName: 'web.fetch', input: {} } }] });
      gateway.emit({ type: 'tool.called', sessionId: input.sessionId, call: { id: 'c1', toolName: 'web.fetch', input: {} } });
      gateway.emit({ type: 'tool.completed', sessionId: input.sessionId, result: { callId: 'c1', ok: true, output: 'ok' } });
      return [
        { role: 'assistant', content: 'Looking.' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', toolName: 'web.fetch', input: {} }] },
        { role: 'tool', content: 'ok', toolResult: { callId: 'c1', ok: true, output: 'ok' } },
        { role: 'assistant', content: 'Found it.' },
      ];
    },
  });
  const { photon } = await setup(t, { gateway });
  photon.receive({ from: PRINCIPAL, text: 'look it up' });
  await waitFor(() => photon.sent.length === 2);
  await pause(80);
  assert.deepEqual(textsOf(photon), ['Looking.', 'Found it.']);
});

test('a runtime turn while a text waits behind it: the runtime turn is texted, then the text is answered', async (t) => {
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const gateway = fakeGateway();
  const dispatch = gateway.dispatch;
  // The text queues behind the runtime turn, as the session's chain would hold it.
  gateway.dispatch = async (input) => {
    await held;
    return dispatch(input);
  };
  const { photon } = await setup(t, { gateway });
  photon.receive({ from: PRINCIPAL, text: 'any news?' });
  await waitFor(() => gateway.dispatched.length === 0 && photon.typing.length > 0);
  await gateway.runtimeTurn(SESSION, { before: 'Task done, writing it up.', after: 'The flight is booked.' });
  await waitFor(() => photon.sent.length === 2);
  release();
  await waitFor(() => photon.sent.length === 3);
  assert.deepEqual(textsOf(photon), ['Task done, writing it up.', 'The flight is booked.', 'echo: any news?']);
});

test('a failed runtime turn texts only what it said as it went, and the next one starts clean', async (t) => {
  const { photon, gateway, logs, dir } = await setup(t);
  const draft = path.join(dir, 'draft.html');
  writeFileSync(draft, '<p>half</p>');
  await gateway.runtimeTurn(SESSION, { before: 'Writing it up.', file: draft, failed: true });
  await pause(80);
  // What it said before its tool went out as it said it; nothing after,
  // not even the file its tool made.
  const shown = () => photon.sent.map((entry) => entry.text ?? `file:${entry.fileName}`);
  assert.deepEqual(shown(), ['Writing it up.']);
  assert.ok(!logs.some((line) => line.startsWith('WARN')), logs.join('\n'));
  // The next runtime turn starts clean: none of the failed one's files.
  await gateway.runtimeTurn(SESSION, { after: 'Second notice.' });
  await waitFor(() => photon.sent.length === 2);
  await pause(30);
  assert.deepEqual(shown(), ['Writing it up.', 'Second notice.']);
});

test('a text whose turn the runtime finished first (after a restart) is not answered twice when its own repeat comes back finished', async (t) => {
  const { photon, gateway, dir } = await setup(t);
  const page = path.join(dir, 'chart.png');
  writeFileSync(page, 'png');
  // The runtime finishes the text's turn with no one rendering it, as the
  // start-up sweep does for a turn parked on an approval, then the text's
  // own delivery reaches the session and finds the turn finished.
  const dispatch = gateway.dispatch;
  gateway.dispatch = async (input) => {
    await gateway.runtimeTurn(input.sessionId, { before: 'Approved, running it.', file: page, after: 'All done.' });
    gateway.finished.set(input.idempotencyKey, {
      id: input.sessionId,
      status: 'completed',
      messages: [
        { role: 'user', content: input.userMessage, idempotencyKey: input.idempotencyKey },
        { role: 'assistant', content: 'Approved, running it.' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', toolName: 'fs.write', input: {} }] },
        { role: 'tool', content: 'ok', toolResult: { callId: 'c1', ok: true, output: { file: page } }, createdAt: new Date().toISOString() },
        { role: 'assistant', content: 'All done.' },
      ],
    });
    return dispatch(input);
  };
  photon.receive({ from: PRINCIPAL, text: 'run the export' });
  await waitFor(() => photon.sent.length === 3);
  await pause(120);
  assert.deepEqual(photon.sent.map((entry) => entry.text ?? `file:${entry.fileName}`), ['Approved, running it.', 'file:chart.png', 'All done.']);
});

test('a text whose turn the runtime finished first still gets the words that runtime turn failed to send', async (t) => {
  const { photon, gateway, logs } = await setup(t);
  // The runtime turn says Done. before its tool and Done. again at the end;
  // the second one can't be sent.
  let failing = false;
  let done = 0;
  photon.failSends((_space, text) => failing && text === 'Done.' && ++done > 1);
  const dispatch = gateway.dispatch;
  gateway.dispatch = async (input) => {
    failing = true;
    await gateway.runtimeTurn(input.sessionId, { before: 'Done.', after: 'Done.' });
    await waitFor(() => logs.some((line) => line.includes("could not send the answer of a turn it didn't start")));
    failing = false;
    gateway.finished.set(input.idempotencyKey, {
      id: input.sessionId,
      status: 'completed',
      messages: [
        { role: 'user', content: input.userMessage, idempotencyKey: input.idempotencyKey },
        { role: 'assistant', content: 'Done.' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', toolName: 'fs.write', input: {} }] },
        { role: 'tool', content: 'ok', toolResult: { callId: 'c1', ok: true, output: 'ok' } },
        { role: 'assistant', content: 'Done.' },
      ],
    });
    return dispatch(input);
  };
  photon.receive({ from: PRINCIPAL, text: 'run it' });
  await waitFor(() => photon.sent.length === 2);
  await pause(120);
  assert.deepEqual(textsOf(photon), ['Done.', 'Done.']);
});
