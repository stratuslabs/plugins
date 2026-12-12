import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { changeOf, createLineIntake, messageOf, noticeOf } from '../lib/intake.js';
import { PhotonStopped } from '../lib/photon.js';

const NOW = Date.parse('2026-12-12T12:00:00.000Z');

/** A received iMessage event as Photon's 2026-07-01 API sends it. */
export const received = ({ id = 'pho_msg_1', content = { type: 'text', format: 'plain', text: 'hi' }, parent, kind = 'human', from = '+15551234567', space = 'pho_spc_1', spaceKind = 'direct', at = '2026-12-12T11:59:00.000Z', deletedAt = null } = {}) => ({
  id: `pho_evt_${id}`,
  type: 'message.received',
  apiVersion: '2026-07-01',
  source: 'imessage.photon',
  timestamp: at,
  data: {
    projectId: 'pho_prj_test',
    object: {
      id, projectId: 'pho_prj_test', platform: 'imessage', status: 'received', content, metadata: {},
      ...(parent ? { parentMessageId: parent } : {}),
      sentBy: { id: 'pho_usr_person', kind, handle: from },
      receivedBy: { id: 'pho_usr_agent', kind: 'agent', handle: '+15550000000' },
      space: { id: space, kind: spaceKind },
      timestamps: { receivedAt: at }, createdAt: at, updatedAt: at, deletedAt,
    },
  },
});

describe('reading Photon 2.0 events', () => {
  it('takes a person\'s text with where it came from and who answers it', () => {
    assert.deepEqual(messageOf(received(), 'pho_prj_test', 9), {
      sequence: 9, from: '+15551234567', service: 'imessage', chatGuid: 'pho_spc_1', group: false, sender: 'pho_usr_agent',
      sentAt: Date.parse('2026-12-12T11:59:00.000Z'), line: 'pho_prj_test', guid: 'pho_msg_1', text: 'hi', attachments: [],
    });
  });

  it('takes an inline reply, files, and a group of parts', () => {
    assert.equal(messageOf(received({ parent: 'pho_msg_0' }), 'l', 1).replyTo, 'pho_msg_0');
    assert.equal(messageOf(received({ parent: 'pho_msg_1' }), 'l', 1).replyTo, undefined);
    assert.deepEqual(messageOf(received({ content: { type: 'attachment', attachmentId: 'pho_att_1' } }), 'l', 1).attachments, [{ id: 'pho_att_1', kind: 'attachment' }]);
    const grouped = messageOf(received({ content: { type: 'group', parts: [{ type: 'text', format: 'plain', text: 'look' }, { type: 'attachment', attachmentId: 'pho_att_2' }, { type: 'voice', attachmentId: 'pho_att_3' }] } }), 'l', 1);
    assert.equal(grouped.text, 'look');
    assert.deepEqual(grouped.attachments, [{ id: 'pho_att_2', kind: 'attachment' }, { id: 'pho_att_3', kind: 'voice' }]);
    // A sticker sent on its own is a file like any other.
    assert.deepEqual(messageOf(received({ content: { type: 'sticker', attachmentId: 'pho_att_4' } }), 'l', 1).attachments, [{ id: 'pho_att_4', kind: 'sticker' }]);
    assert.equal(messageOf(received({ spaceKind: 'group' }), 'l', 1).group, true);
  });

  it('skips what carries nothing to answer', () => {
    assert.equal(messageOf(received({ kind: 'agent' }), 'l', 1), undefined);
    assert.equal(messageOf(received({ deletedAt: '2026-12-12T11:59:30.000Z' }), 'l', 1), undefined);
    assert.equal(messageOf(received({ content: { type: 'text', format: 'plain', text: '   ' } }), 'l', 1), undefined);
    assert.equal(messageOf(received({ content: { type: 'typing', active: true } }), 'l', 1), undefined);
    assert.equal(messageOf({ ...received(), type: 'message.delivered' }, 'l', 1), undefined);
    const sent = received();
    sent.data.object.status = 'dispatched';
    assert.equal(messageOf(sent, 'l', 1), undefined);
    assert.equal(messageOf(received({ parent: 'pho_msg_0', content: { type: 'reaction', reaction: 'love', kind: 'native' } }), 'l', 1), undefined);
  });

  it('takes a tapback or a sticker on a text as a notice', () => {
    const tapback = noticeOf(received({ id: 'pho_msg_7', parent: 'pho_msg_0', content: { type: 'reaction', reaction: 'love', kind: 'native' } }), 'l', 3);
    assert.equal(tapback.guid, 'notice:pho_msg_7');
    assert.deepEqual(tapback.notice, { target: 'pho_msg_0', reaction: { kind: 'love' } });
    assert.deepEqual(noticeOf(received({ parent: 'pho_msg_0', content: { type: 'reaction', reaction: '🔥' } }), 'l', 3).notice.reaction, { kind: 'emoji', emoji: '🔥' });
    const sticker = noticeOf(received({ parent: 'pho_msg_0', content: { type: 'sticker', attachmentId: 'pho_att_9' } }), 'l', 3);
    assert.deepEqual(sticker.notice, { target: 'pho_msg_0', sticker: { id: 'pho_att_9', kind: 'sticker' } });
    assert.deepEqual(sticker.attachments, [{ id: 'pho_att_9', kind: 'sticker' }]);
    assert.equal(noticeOf(received({ content: { type: 'reaction', reaction: 'love', kind: 'native' } }), 'l', 3), undefined);
    assert.equal(noticeOf(received({ parent: 'pho_msg_0' }), 'l', 3), undefined);
  });

  it('takes an edit or an unsend of a text as a change', () => {
    const edit = changeOf(received({ id: 'pho_msg_8', parent: 'pho_msg_0', content: { type: 'message.update', content: { type: 'text', format: 'plain', text: 'new words' } } }), 'l', 4);
    assert.equal(edit.guid, 'change:pho_msg_8');
    assert.deepEqual(edit.change, { target: 'pho_msg_0', edited: 'new words' });
    assert.deepEqual(changeOf(received({ parent: 'pho_msg_0', content: { type: 'message.delete' } }), 'l', 4).change, { target: 'pho_msg_0', unsent: true });
    assert.equal(changeOf(received({ parent: 'pho_msg_0', content: { type: 'message.update', content: { type: 'text', format: 'plain', text: ' ' } } }), 'l', 4), undefined);
    assert.equal(messageOf(received({ parent: 'pho_msg_0', content: { type: 'message.delete' } }), 'l', 4), undefined);
  });
});

/** A stream the test drives: `push` a delivery, `fail` or `end` it. */
const fakeStream = (startSeq) => {
  const queue = [];
  let ended;
  let wake = () => {};
  let resolveStart;
  let rejectStart;
  const stream = {
    started: new Promise((resolve, reject) => {
      resolveStart = resolve;
      rejectStart = reject;
    }),
    closed: false,
    ack: (seq = startSeq) => resolveStart(seq),
    refuse: (error) => rejectStart(error),
    push: (seq, event) => {
      queue.push({ seq, event });
      wake();
    },
    fail: (error) => {
      ended = { error };
      wake();
    },
    async close() {
      stream.closed = true;
      ended ??= {};
      // As the real stream does: a close before Photon took the
      // subscription fails the start.
      rejectStart(new Error('the event stream was closed'));
      wake();
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (queue.length > 0) {
          yield queue.shift();
          continue;
        }
        if (ended) {
          if (ended.error) {
            throw ended.error;
          }
          return;
        }
        await new Promise((resolve) => {
          wake = resolve;
        });
      }
    },
  };
  stream.started.catch(() => {});
  return stream;
};

const until = async (check, what) => {
  for (let i = 0; i < 200; i += 1) {
    if (check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.fail(`timed out waiting for ${what}`);
};

const intakeWith = ({ stored, handle = () => 'settled', retryMs = [1, 1] } = {}) => {
  const opened = [];
  const saved = [];
  const warnings = [];
  let position = stored;
  const intake = createLineIntake({
    client: {
      events: ({ startSeq }) => {
        const stream = fakeStream(startSeq);
        stream.startSeq = startSeq;
        opened.push(stream);
        return stream;
      },
    },
    line: { key: 'pho_prj_test' },
    position: { get: () => position, set: (value) => { position = value; saved.push(value); } },
    handle,
    warn: (line) => warnings.push(line),
    now: () => NOW,
    retryMs,
  });
  return { intake, opened, saved, warnings, position: () => position };
};

describe('the intake on a Photon 2.0 project', () => {
  it('starts from now on the first time, at the cursor Photon acknowledges', async () => {
    const { intake, opened, position } = intakeWith();
    void intake.start();
    await until(() => opened.length === 1, 'a stream');
    assert.equal(opened[0].startSeq, 0);
    opened[0].ack(40);
    await until(() => position() !== undefined, 'the first position');
    assert.deepEqual(position(), { cursor: 40, settled: [] });
    await intake.stop();
  });

  it('resumes after its saved cursor, answers in order, and moves the cursor only past settled events', async () => {
    let release;
    const handled = [];
    const { intake, opened, position } = intakeWith({
      stored: { cursor: 10, settled: [] },
      handle: (message) => {
        handled.push(message.guid);
        return message.guid === 'pho_msg_a' ? new Promise((resolve) => { release = resolve; }) : 'settled';
      },
    });
    void intake.start();
    await until(() => opened.length === 1, 'a stream');
    assert.equal(opened[0].startSeq, 10);
    opened[0].ack(10);
    opened[0].push(11, received({ id: 'pho_msg_a' }));
    opened[0].push(12, received({ id: 'pho_msg_b' }));
    opened[0].push(12, received({ id: 'pho_msg_b' }));
    await until(() => handled.length === 2, 'both texts');
    assert.deepEqual(handled, ['pho_msg_a', 'pho_msg_b']);
    assert.deepEqual(position(), { cursor: 10, settled: [12] });
    release('settled');
    await until(() => position().cursor === 12, 'the cursor to move');
    assert.deepEqual(position(), { cursor: 12, settled: [] });
    await intake.stop();
  });

  it('settles what is not for the agent without handing it over', async () => {
    const handled = [];
    const { intake, opened, position } = intakeWith({ stored: { cursor: 1, settled: [] }, handle: (message) => handled.push(message.guid) });
    void intake.start();
    await until(() => opened.length === 1, 'a stream');
    opened[0].ack(1);
    opened[0].push(2, { id: 'pho_evt_x', type: 'message.delivered', data: { object: {} } });
    opened[0].push(3, received({ kind: 'agent' }));
    await until(() => position().cursor === 3, 'the cursor');
    assert.deepEqual(handled, []);
    await intake.stop();
  });

  it('does not answer a text older than the catch-up limit', async () => {
    const handled = [];
    const { intake, opened, position } = intakeWith({ stored: { cursor: 1, settled: [] }, handle: (message) => handled.push(message.guid) });
    void intake.start();
    await until(() => opened.length === 1, 'a stream');
    opened[0].ack(1);
    opened[0].push(2, received({ at: '2026-12-11T11:00:00.000Z' }));
    await until(() => position().cursor === 2, 'the cursor');
    assert.deepEqual(handled, []);
    await intake.stop();
  });

  it('reconnects after a drop from the last event it handed over, even one still being answered', async () => {
    const { intake, opened, position } = intakeWith({ stored: { cursor: 5, settled: [] }, handle: () => new Promise(() => {}) });
    void intake.start();
    await until(() => opened.length === 1, 'a stream');
    opened[0].ack(5);
    opened[0].push(6, received());
    opened[0].fail(new Error('Photon closed the event stream (transport close)'));
    await until(() => opened.length === 2, 'a second stream');
    assert.equal(opened[1].startSeq, 6);
    assert.equal(position().cursor, 5);
    // stop() waits for turns under way; this one never ends, so don't.
    void intake.stop();
  });

  it('waits as long as Photon asks before subscribing again', async () => {
    const { intake, opened } = intakeWith({ stored: { cursor: 5, settled: [] }, retryMs: [60_000] });
    void intake.start();
    await until(() => opened.length === 1, 'a stream');
    const busy = new Error('Photon turned down the event subscription (upstream_unavailable)');
    busy.retryAfterMs = 5;
    opened[0].refuse(busy);
    await until(() => opened.length === 2, 'a second stream within the asked wait');
    await intake.stop();
  });

  it('stops reading, and says so, on an error Photon says retrying will not fix', async () => {
    const { intake, opened, warnings } = intakeWith({ stored: { cursor: 5, settled: [] } });
    const running = intake.start();
    await until(() => opened.length === 1, 'a stream');
    opened[0].ack(5);
    opened[0].fail(new PhotonStopped('Photon stopped the event stream (protocol_violation)', 'protocol_violation'));
    await running;
    assert.equal(opened.length, 1);
    assert.match(warnings.at(-1), /protocol_violation.*Not reading iMessage until the daemon restarts/);
    await intake.stop();
  });

  it('keeps a text whose answer could not go out, holding the cursor', async () => {
    const { intake, opened, position } = intakeWith({ stored: { cursor: 1, settled: [] }, handle: () => 'kept' });
    void intake.start();
    await until(() => opened.length === 1, 'a stream');
    opened[0].ack(1);
    opened[0].push(2, received());
    await until(() => intake.status().kept.length === 1, 'the kept text');
    assert.deepEqual(position(), { cursor: 1, settled: [] });
    await intake.stop();
    assert.equal(opened[0].closed, true);
  });
});
