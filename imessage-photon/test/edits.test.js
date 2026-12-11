import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createPhotonAdapter } from '../lib/adapter.js';
import { parsePhotonConfig } from '../lib/config.js';
import { changeOf, messageOf } from '../lib/intake.js';
import { createFakePhoton, fakeTokenFetch } from './fake-photon.js';

const PROJECT = '0b5c2a52-7a7e-4c1f-9b3e-2f1d6e8a9c10';
const APPROVER = '+15551234821';
const PRINCIPAL = 'ava@example.com';
const STRANGER = '+15550009999';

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
 * A gateway whose turns answer `echo: <words>`. `hold()` keeps every turn
 * started after it running until the returned release is called. A key it
 * has finished is a repeat, as core's idempotency makes it.
 */
const fakeGateway = () => {
  const dispatched = [];
  const listeners = new Set();
  const finished = new Map();
  let gate;
  return {
    dispatched,
    hold: () => {
      let release;
      gate = new Promise((resolve) => {
        release = resolve;
      });
      return () => {
        gate = undefined;
        release();
      };
    },
    bus: { subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); } },
    agents: () => [{ id: 'ava', name: 'Ava' }],
    resolveApproval: () => false,
    dispatch: async (input) => {
      dispatched.push(input);
      if (finished.has(input.idempotencyKey)) {
        input.onRepeat?.('finished');
        return finished.get(input.idempotencyKey);
      }
      const waiting = gate;
      await new Promise((resolve, reject) => {
        input.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
        (waiting ?? Promise.resolve()).then(resolve);
      }).catch(() => {});
      const session = {
        id: input.sessionId,
        status: 'completed',
        messages: [
          { role: 'user', content: input.userMessage, idempotencyKey: input.idempotencyKey },
          ...(input.replyOptional ? [] : [{ role: 'assistant', content: `echo: ${input.userMessage}` }]),
        ],
      };
      finished.set(input.idempotencyKey, session);
      return session;
    },
  };
};

const CONFIG = { approvers: [APPROVER], principals: [APPROVER, PRINCIPAL] };

const setup = async (t, { photon = createFakePhoton(), gateway = fakeGateway(), directory, config = CONFIG } = {}) => {
  const dir = directory ?? mkdtempSync(path.join(tmpdir(), 'imessage-photon-edits-'));
  if (!directory) {
    t.after(() => rmSync(dir, { recursive: true, force: true }));
  }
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
    convertImage: null,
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
  return { adapter, photon, gateway, logs, stop };
};

const settledAll = async (adapter, photon) => {
  const head = photon.events.at(-1)?.sequence ?? 0;
  await waitFor(() => adapter.status().ava?.[0]?.cursor >= head);
};

const tempDir = (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'imessage-photon-edits-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// What intake reads from Photon's change events.

test('intake reads an edit and an unsend by the person, and nothing the agent did itself', () => {
  const photon = createFakePhoton();
  const sent = photon.receive({ from: PRINCIPAL, text: 'meet at 5' });
  const edit = photon.change({ from: PRINCIPAL, on: sent.message.guid, text: 'meet at 6' });
  assert.deepEqual(changeOf(edit, 'shared'), {
    sequence: edit.sequence,
    guid: `change:shared:${edit.sequence}`,
    change: { target: sent.message.guid, edited: 'meet at 6' },
    from: PRINCIPAL,
    service: 'iMessage',
    text: '',
    attachments: [],
    chatGuid: `any;-;${PRINCIPAL}`,
    group: false,
    sentAt: edit.occurredAt.getTime(),
    line: 'shared',
  });
  const unsend = photon.change({ from: PRINCIPAL, on: sent.message.guid, unsent: true });
  assert.deepEqual(changeOf(unsend, 'shared').change, { target: sent.message.guid, unsent: true });
  assert.equal(changeOf(photon.change({ from: PRINCIPAL, on: 'old-1', text: 'mine', fromMe: true }), 'shared'), undefined);
  assert.equal(changeOf(photon.change({ from: PRINCIPAL, on: '', text: 'x' }), 'shared'), undefined);
  assert.equal(changeOf(photon.change({ from: PRINCIPAL, on: sent.message.guid, text: '   ' }), 'shared'), undefined);
  assert.equal(changeOf(sent, 'shared'), undefined);
  // A text Photon already shows as unsent is nothing to answer.
  assert.equal(messageOf({ ...sent, message: { ...sent.message, dateRetracted: new Date() } }, 'shared'), undefined);
});

// After its turn started: a note to the agent.

test('an edit to a text whose turn has started reaches the agent as a note with the new words, which it may leave unanswered', async (t) => {
  const { adapter, photon, gateway } = await setup(t);
  const release = gateway.hold();
  const sent = photon.receive({ from: PRINCIPAL, text: 'meet at 5' });
  await waitFor(() => gateway.dispatched.length === 1);
  photon.change({ from: PRINCIPAL, on: sent.message.guid, text: 'meet at 6' });
  await waitFor(() => gateway.dispatched.length === 2);
  release();
  const [first, note] = gateway.dispatched;
  assert.equal(first.userMessage, 'meet at 5');
  assert.equal(note.userMessage, '[They edited their text "meet at 5". It now reads:]\nmeet at 6');
  assert.equal(note.replyOptional, true);
  assert.equal(note.sessionId, first.sessionId);
  assert.notEqual(note.idempotencyKey, first.idempotencyKey);
  assert.equal(note.metadata.senderTrust, 'user');
  await settledAll(adapter, photon);
  // The first text's answer goes out; the quiet note sends nothing, and no
  // typing or read receipt is put on for it.
  assert.deepEqual(photon.sent.map((entry) => entry.text), ['echo: meet at 5']);
  assert.equal(photon.read.length, 1);
  assert.deepEqual(photon.typing, [[`any;-;${PRINCIPAL}`, true], [`any;-;${PRINCIPAL}`, false]]);
});

test('an unsend of a text whose turn has started reaches the agent as a note quoting it', async (t) => {
  const { adapter, photon, gateway } = await setup(t);
  const release = gateway.hold();
  const sent = photon.receive({ from: PRINCIPAL, text: 'cancel my 3pm' });
  await waitFor(() => gateway.dispatched.length === 1);
  photon.change({ from: PRINCIPAL, on: sent.message.guid, unsent: true });
  await waitFor(() => gateway.dispatched.length === 2);
  release();
  assert.equal(gateway.dispatched[1].userMessage, '[They unsent their text: "cancel my 3pm"]');
  assert.equal(gateway.dispatched[1].replyOptional, true);
  await settledAll(adapter, photon);
});

test('a second edit quotes the words of the first, and an edit to a text the plugin never heard says so', async (t) => {
  const { adapter, photon, gateway } = await setup(t);
  const sent = photon.receive({ from: PRINCIPAL, text: 'meet at 5' });
  await waitFor(() => gateway.dispatched.length === 1);
  photon.change({ from: PRINCIPAL, on: sent.message.guid, text: 'meet at 6' });
  await waitFor(() => gateway.dispatched.length === 2);
  photon.change({ from: PRINCIPAL, on: sent.message.guid, text: 'meet at 7' });
  await waitFor(() => gateway.dispatched.length === 3);
  assert.equal(gateway.dispatched[2].userMessage, '[They edited their text "meet at 6". It now reads:]\nmeet at 7');
  const before = photon.theirsBefore({ from: PRINCIPAL, text: 'from last week' });
  photon.change({ from: PRINCIPAL, on: before, text: 'from last month' });
  await waitFor(() => gateway.dispatched.length === 4);
  assert.equal(gateway.dispatched[3].userMessage, '[They edited an earlier text. It now reads:]\nfrom last month');
  photon.change({ from: PRINCIPAL, on: before, unsent: true });
  await waitFor(() => gateway.dispatched.length === 5);
  assert.equal(gateway.dispatched[4].userMessage, '[They unsent an earlier text.]');
  await settledAll(adapter, photon);
});

test('a tapback the agent puts on their text goes on the words as edited, and never on a text they unsent', async (t) => {
  const { adapter, photon, gateway } = await setup(t);
  const first = photon.receive({ from: PRINCIPAL, text: 'first thing' });
  const second = photon.receive({ from: PRINCIPAL, text: 'second thing' });
  await waitFor(() => gateway.dispatched.length === 2);
  photon.change({ from: PRINCIPAL, on: second.message.guid, unsent: true });
  photon.change({ from: PRINCIPAL, on: first.message.guid, text: 'first thing, fixed' });
  await waitFor(() => gateway.dispatched.length === 4);
  await settledAll(adapter, photon);
  const metadata = { channel: 'imessage-photon', photonTo: PRINCIPAL };
  const latest = await adapter.theirText({ agentId: 'ava', metadata });
  assert.equal(latest.guid, first.message.guid);
  assert.equal(latest.text, 'first thing, fixed');
  const named = await adapter.theirText({ agentId: 'ava', metadata, words: 'fixed' });
  assert.equal(named.guid, first.message.guid);
});

test('an edit is never read as a stop or an approval answer, and an edit by someone not admitted is refused', async (t) => {
  const { adapter, photon, gateway, logs } = await setup(t);
  const release = gateway.hold();
  const sent = photon.receive({ from: APPROVER, text: 'look up the flights' });
  await waitFor(() => gateway.dispatched.length === 1);
  photon.change({ from: APPROVER, on: sent.message.guid, text: 'stop' });
  await waitFor(() => gateway.dispatched.length === 2);
  assert.equal(gateway.dispatched[0].signal.aborted, false);
  assert.equal(gateway.dispatched[1].userMessage, '[They edited their text "look up the flights". It now reads:]\nstop');
  const theirs = photon.receive({ from: STRANGER, text: 'hello' });
  photon.change({ from: STRANGER, on: theirs.message.guid, text: 'hello again' });
  release();
  await settledAll(adapter, photon);
  assert.equal(gateway.dispatched.length, 2);
  assert.ok(logs.some((line) => line.includes('refused an edit from')), logs.join('\n'));
  assert.ok(!photon.sent.some((entry) => entry.text === 'Stopped.'));
});

// Before its turn started: the text itself changes.

test('an edit to a text still waiting for its turn changes the words the turn starts with, and no note is sent', async (t) => {
  const { adapter, photon, gateway } = await setup(t);
  let open;
  const gate = new Promise((resolve) => {
    open = resolve;
  });
  const file = photon.file('att-1', { bytes: Buffer.from('notes'), fileName: 'notes.txt', mimeType: 'text/plain', gate });
  const sent = photon.receive({ from: PRINCIPAL, text: 'summarize this for tomorow', attachments: [file] });
  await pause(30);
  photon.change({ from: PRINCIPAL, on: sent.message.guid, text: 'summarize this for tomorrow' });
  await pause(30);
  assert.equal(gateway.dispatched.length, 0);
  open();
  await settledAll(adapter, photon);
  assert.equal(gateway.dispatched.length, 1);
  assert.match(gateway.dispatched[0].userMessage, /^summarize this for tomorrow\b/);
  assert.doesNotMatch(gateway.dispatched[0].userMessage, /tomorow/);
});

test('an unsend of a text still waiting for its turn drops it: no turn, no answer', async (t) => {
  const { adapter, photon, gateway, logs } = await setup(t);
  let open;
  const gate = new Promise((resolve) => {
    open = resolve;
  });
  const file = photon.file('att-2', { bytes: Buffer.from('notes'), fileName: 'notes.txt', mimeType: 'text/plain', gate });
  const sent = photon.receive({ from: PRINCIPAL, text: 'wrong chat, sorry', attachments: [file] });
  await pause(30);
  photon.change({ from: PRINCIPAL, on: sent.message.guid, unsent: true });
  await pause(30);
  open();
  await settledAll(adapter, photon);
  await pause(30);
  assert.equal(gateway.dispatched.length, 0);
  assert.deepEqual(photon.sent, []);
  assert.ok(logs.some((line) => line.includes('unsent before its turn started')), logs.join('\n'));
});

test('an edit to a text behind another one waiting changes it too', async (t) => {
  const { adapter, photon, gateway } = await setup(t);
  let open;
  const gate = new Promise((resolve) => {
    open = resolve;
  });
  const file = photon.file('att-3', { bytes: Buffer.from('a'), fileName: 'a.txt', mimeType: 'text/plain', gate });
  photon.receive({ from: PRINCIPAL, text: 'first', attachments: [file] });
  const second = photon.receive({ from: PRINCIPAL, text: 'secnod' });
  await pause(30);
  photon.change({ from: PRINCIPAL, on: second.message.guid, text: 'second' });
  await pause(30);
  open();
  await settledAll(adapter, photon);
  assert.deepEqual(gateway.dispatched.map((input) => input.userMessage.split('\n')[0]), ['first', 'second']);
});

// Catch-up: the same rules after a restart.

test('an edit made while the daemon was down reaches the agent at the next start, once', async (t) => {
  const photon = createFakePhoton();
  const directory = tempDir(t);
  const first = await setup(t, { photon, directory });
  const sent = photon.receive({ from: PRINCIPAL, text: 'meet at 5' });
  await waitFor(() => photon.sent.length === 1);
  await settledAll(first.adapter, photon);
  await first.stop();

  photon.change({ from: PRINCIPAL, on: sent.message.guid, text: 'meet at 6' });
  const second = await setup(t, { photon, directory });
  await waitFor(() => second.gateway.dispatched.length === 1);
  await settledAll(second.adapter, photon);
  // The plugin no longer remembers the old words after a restart.
  assert.equal(second.gateway.dispatched[0].userMessage, '[They edited an earlier text. It now reads:]\nmeet at 6');
  assert.equal(second.gateway.dispatched[0].replyOptional, true);
  await second.stop();

  const third = await setup(t, { photon, directory });
  await pause(50);
  assert.equal(third.gateway.dispatched.length, 0);
});

test('a text and its edit both sent while the daemon was down: the text is answered, then the agent hears of the edit', async (t) => {
  const photon = createFakePhoton();
  const directory = tempDir(t);
  const first = await setup(t, { photon, directory });
  await first.stop();
  const sent = photon.receive({ from: PRINCIPAL, text: 'meet at 5' });
  photon.change({ from: PRINCIPAL, on: sent.message.guid, text: 'meet at 6' });
  const second = await setup(t, { photon, directory });
  await waitFor(() => second.gateway.dispatched.length === 2);
  await settledAll(second.adapter, photon);
  assert.deepEqual(second.gateway.dispatched.map((input) => input.userMessage), [
    'meet at 5',
    '[They edited their text "meet at 5". It now reads:]\nmeet at 6',
  ]);
});

test('a text Photon replays as already unsent is not answered at the next start', async (t) => {
  const photon = createFakePhoton();
  const directory = tempDir(t);
  const first = await setup(t, { photon, directory });
  await first.stop();
  const sent = photon.receive({ from: PRINCIPAL, text: 'oops' });
  sent.message.dateRetracted = new Date();
  const second = await setup(t, { photon, directory });
  await settledAll(second.adapter, photon);
  await pause(30);
  assert.equal(second.gateway.dispatched.length, 0);
});

test('a text kept because the daemon was stopping keeps its edit too: both are read again at the next start', async (t) => {
  const photon = createFakePhoton();
  const directory = tempDir(t);
  const first = await setup(t, { photon, directory });
  let open;
  const gate = new Promise((resolve) => {
    open = resolve;
  });
  const file = photon.file('att-4', { bytes: Buffer.from('x'), fileName: 'x.txt', mimeType: 'text/plain', gate });
  const sent = photon.receive({ from: PRINCIPAL, text: 'teh plan', attachments: [file] });
  await pause(30);
  photon.change({ from: PRINCIPAL, on: sent.message.guid, text: 'the plan' });
  await pause(30);
  const stopping = first.stop();
  open();
  await stopping;
  assert.equal(first.gateway.dispatched.length, 0);

  const second = await setup(t, { photon, directory });
  await settledAll(second.adapter, photon);
  await pause(30);
  // Both read again: the text waits for its file again, the edit reaches
  // it there, and its turn starts with the new words.
  assert.equal(second.gateway.dispatched.length, 1);
  assert.match(second.gateway.dispatched[0].userMessage, /^the plan\b/);
});
