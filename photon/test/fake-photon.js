import { deflateSync } from 'node:zlib';

/**
 * A stand-in Photon 2.0 project with the surface lib/photon.js's
 * `createPhotonClient` gives the channel, over a numbered event log:
 *
 * - `events({ startSeq })`: a stream whose `started` resolves with the
 *   cursor Photon acknowledges (the head when `startSeq` is 0), then hands
 *   over `{ seq, event }` for every event after it, then live ones;
 * - `send`: a text, attachment, typing, reaction or sticker into a space,
 *   recorded under its idempotency key, a repeated key dropped as Photon
 *   replays it;
 * - `markRead`, `upload`, `attachment`, `download`, `message`, `recent`,
 *   `assignments`, `userFor`, `spaceWith` and `check`.
 *
 * `receive`, `react` and `change` append a person's message, tapback or
 * sticker, or edit or unsend to the log as Photon's 2026-07-01
 * `message.received` events, and push it to every live stream; `drop`
 * fails the live streams, as a lost connection does; `offline` makes new
 * streams fail until it is cleared.
 */

export const PROJECT_ID = 'pho_prj_test';
export const AGENT_USER = 'pho_usr_agent';
export const AGENT_HANDLE = '+15550000000';

/** The direct space Photon keeps with `handle`. */
export const spaceOf = (handle) => `pho_spc_${handle}`;

/** The user Photon knows `handle` as. */
export const userOf = (handle) => `pho_usr_${handle}`;

const iso = (at) => new Date(at).toISOString();

/** One subscription to the event log. */
class EventStream {
  constructor({ ack, backlog, onClose, refuse }) {
    this.queue = [...backlog];
    this.wake = () => {};
    this.ended = undefined;
    this.closed = false;
    this.onClose = onClose;
    this.started = refuse ? Promise.reject(refuse) : Promise.resolve(ack);
    this.started.catch(() => {});
    if (refuse) {
      this.ended = { error: refuse };
    }
  }

  push(delivery) {
    if (this.ended === undefined) {
      this.queue.push(delivery);
      this.wake();
    }
  }

  fail(error) {
    if (this.ended === undefined) {
      this.ended = { error };
      this.onClose(this);
      this.wake();
    }
  }

  async close() {
    this.closed = true;
    if (this.ended === undefined) {
      this.ended = {};
    }
    this.onClose(this);
    this.wake();
  }

  async *[Symbol.asyncIterator]() {
    for (;;) {
      if (this.queue.length > 0 && this.ended?.error === undefined) {
        yield this.queue.shift();
        continue;
      }
      if (this.ended !== undefined) {
        if (this.ended.error) {
          throw this.ended.error;
        }
        return;
      }
      // A real stream holds a socket open while it waits; so does this, or
      // a test waiting on it would end with the event loop.
      const socket = setInterval(() => {}, 1000);
      try {
        await new Promise((resolve) => {
          this.wake = resolve;
        });
      } finally {
        clearInterval(socket);
      }
    }
  }
}

/**
 * `history` is how many events the project had before the agent first
 * read it (Photon acknowledges a first subscription at its newest event,
 * so a project that never had one can't be resumed from before its first).
 */
export const createFakePhoton = ({ history = 1 } = {}) => {
  const log = [];
  const events = [];
  const live = new Set();
  const sent = [];
  const typing = [];
  const read = [];
  const created = [];
  const catchUps = [];
  const files = new Map();
  const downloads = [];
  const seenKeys = new Set();
  const uploads = [];
  const attachmentSends = [];
  // id -> a message in the project, sent or received, as `message` returns it.
  const byId = new Map();
  const reactions = [];
  // Shared-line assignments, as `assignments()` lists them; `assignmentReads` counts the lists.
  const assigned = [];
  let assignmentReads = 0;
  let failAssignment;
  let failReact = () => false;
  let failGet = () => false;
  let failList = () => false;
  let failUpload = () => false;
  let failAttachment = () => false;
  let failSend = () => false;
  let failRead;
  let refuseKey;
  let noAgent = false;
  let sequence = 0;
  let messageCount = 0;
  let offline;
  let rejectCursor;

  const user = (handle, kind = 'human') => ({ id: kind === 'agent' ? AGENT_USER : userOf(handle), kind, handle });
  const agent = user(AGENT_HANDLE, 'agent');

  /** A message object as Photon's API describes one. */
  const messageObject = ({ id, from, mine = false, space, content, parent, at = Date.now(), platform = 'imessage', spaceKind = 'direct' }) => ({
    id,
    projectId: PROJECT_ID,
    platform,
    status: mine ? 'dispatched' : 'received',
    content,
    metadata: {},
    ...(parent !== undefined ? { parentMessageId: parent } : {}),
    sentBy: mine ? agent : user(from),
    ...(mine ? {} : { receivedBy: agent }),
    space: { id: space, kind: spaceKind },
    timestamps: mine ? {} : { receivedAt: iso(at) },
    createdAt: iso(at),
    updatedAt: iso(at),
    deletedAt: null,
  });

  /** Appends `object` to the log as a `message.received` event and hands it to every live stream. */
  const append = (object, type = 'message.received') => {
    sequence += 1;
    const event = {
      id: `pho_evt_${sequence}`,
      type,
      apiVersion: '2026-07-01',
      source: 'imessage.photon',
      timestamp: object?.createdAt ?? iso(Date.now()),
      data: { projectId: PROJECT_ID, object },
    };
    const delivery = { seq: sequence, event };
    log.push(delivery);
    const appended = { ...event, sequence, object };
    events.push(appended);
    for (const stream of live) {
      stream.push(delivery);
    }
    return appended;
  };

  const keyed = (key) => {
    if (key !== undefined && seenKeys.has(key)) {
      return true;
    }
    if (key !== undefined) {
      seenKeys.add(key);
    }
    return false;
  };

  const client = {
    check: async () => {
      if (refuseKey) {
        throw refuseKey;
      }
      return { id: PROJECT_ID };
    },
    send: async ({ spaceId, senderId, content, parentMessageId, key }) => {
      const replyTo = parentMessageId;
      if (content?.type === 'typing') {
        typing.push([spaceId, content.active]);
        return { id: 'typing' };
      }
      if (content?.type === 'reaction' || content?.type === 'sticker') {
        if (failReact(content.type) === true) {
          throw new Error(`Photon refused the ${content.type === 'reaction' ? 'tapback' : 'sticker'}: test`);
        }
        if (!keyed(key)) {
          if (content.type === 'reaction') {
            reactions.push({ chat: spaceId, message: replyTo, reaction: content.reaction, kind: content.kind, key });
          } else {
            const upload = uploads.find((entry) => entry.id === content.attachmentId);
            if (!upload) {
              throw new Error(`no attachment ${content.attachmentId}: test`);
            }
            reactions.push({ chat: spaceId, message: replyTo, sticker: upload.fileName, data: upload.data, key });
          }
        }
        return { id: `reaction-${reactions.length}` };
      }
      if (content?.type === 'attachment') {
        attachmentSends.push({ chat: spaceId, attachment: content.attachmentId, key });
        const upload = uploads.find((entry) => entry.id === content.attachmentId);
        if (!upload) {
          throw new Error(`no attachment ${content.attachmentId}: test`);
        }
        if (failAttachment(spaceId, upload.fileName) === true) {
          throw new Error('Photon refused the attachment: test');
        }
        const repeat = keyed(key);
        if (!repeat) {
          sent.push({ chat: spaceId, fileName: upload.fileName, data: upload.data, key, sender: senderId });
        }
        return { id: repeat ? 'repeat' : `out-${sent.length}` };
      }
      const text = content?.text;
      const failure = failSend(spaceId, text, { replyTo });
      if (failure === true) {
        throw new Error('Photon could not send: test');
      }
      if (failure === 'reused') {
        // Photon has this key from a send with another body: that one went out.
        throw Object.assign(new Error('Photon: 422 IDEMPOTENCY_KEY_REUSED'), { status: 422, code: 'IDEMPOTENCY_KEY_REUSED' });
      }
      if (failure === 'refuse') {
        // Turned down for good, as Photon answers a request it won't take.
        throw Object.assign(new Error('Photon: 422 INVALID_CONTENT'), { status: 422, code: 'INVALID_CONTENT' });
      }
      const repeat = keyed(key);
      if (!repeat) {
        sent.push({ chat: spaceId, text, key, sender: senderId, format: content?.format, ...(replyTo !== undefined ? { replyTo } : {}) });
        const id = `out-${sent.length}`;
        byId.set(id, messageObject({ id, mine: true, space: spaceId, content }));
      }
      if (failure === 'after') {
        // Photon took it, and the answer was lost on the way back.
        throw new Error('deadline exceeded: test');
      }
      return { id: repeat ? 'repeat' : `out-${sent.length}` };
    },
    markRead: async ({ spaceId, actorId }) => {
      if (failRead === 'hang') {
        return new Promise(() => {});
      }
      if (failRead === 'throw') {
        throw new Error('Photon refused markRead: test');
      }
      read.push(spaceId);
      return { spaceId, actorId };
    },
    upload: async ({ name, type, data, key }) => {
      if (failUpload(name) === true) {
        throw new Error('Photon refused the upload: test');
      }
      const id = `pho_att_up_${uploads.length + 1}`;
      uploads.push({ id, fileName: name, type, data: Buffer.from(data), key });
      return { id, filename: name, contentType: type ?? 'application/octet-stream', sizeBytes: data.length };
    },
    attachment: async (attachmentId) => {
      const file = files.get(attachmentId);
      if (!file) {
        throw new Error(`NOT_FOUND: no such attachment: test`);
      }
      return { id: attachmentId, filename: file.fileName, contentType: file.mimeType, sizeBytes: file.totalBytes };
    },
    download: async (attachmentId, { signal } = {}) => {
      const record = { guid: attachmentId, sent: 0, closed: false };
      downloads.push(record);
      const file = files.get(attachmentId);
      if (!file) {
        throw new Error('NOT_FOUND: no such attachment: test');
      }
      if (file.gate) {
        const socket = setInterval(() => {}, 1000);
        try {
          await Promise.race([file.gate, new Promise((resolve, reject) => {
            if (signal?.aborted) {
              reject(signal.reason ?? new Error('aborted'));
            }
            signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
          })]);
        } catch (error) {
          record.closed = true;
          throw error;
        } finally {
          clearInterval(socket);
        }
      }
      if (file.fail) {
        throw file.fail;
      }
      record.sent = file.bytes.length;
      record.closed = true;
      return Buffer.from(file.bytes);
    },
    message: async (id) => {
      if (failGet(id) === true) {
        throw new Error('Photon refused get: test');
      }
      const found = byId.get(id);
      if (!found) {
        throw new Error(`NOT_FOUND: no message ${id}: test`);
      }
      return found;
    },
    recent: async ({ spaceId }) => {
      if (failList() === true) {
        throw new Error('Photon refused the list: test');
      }
      // Oldest first, as a page may come: the plugin must not rely on the order.
      return [...byId.values()].filter((message) => message.space.id === spaceId).slice(-100);
    },
    assignments: async () => {
      assignmentReads += 1;
      if (typeof failAssignment?.slowMs === 'number') {
        await new Promise((resolve) => setTimeout(resolve, failAssignment.slowMs));
      } else if (failAssignment) {
        throw failAssignment;
      }
      return assigned.map((row) => ({ ...row }));
    },
    agentUser: async () => (noAgent ? undefined : AGENT_USER),
    userFor: async (handle) => {
      created.push(handle);
      return user(handle);
    },
    spaceWith: async (participantIds) => {
      const person = participantIds.find((participant) => participant !== AGENT_USER);
      return { id: spaceOf(person.replace(/^pho_usr_/, '')), kind: 'direct', participantIds };
    },
    events: ({ startSeq }) => {
      catchUps.push(startSeq);
      const head = log.at(-1)?.seq ?? 0;
      let refuse = offline;
      if (!refuse && rejectCursor && startSeq !== 0) {
        refuse = rejectCursor;
        rejectCursor = undefined;
      }
      const ack = startSeq > 0 ? startSeq : head;
      const stream = new EventStream({
        ack,
        backlog: refuse ? [] : log.filter((delivery) => delivery.seq > ack),
        refuse,
        onClose: (closed) => live.delete(closed),
      });
      if (!refuse) {
        live.add(stream);
      }
      return stream;
    },
    closed: false,
    async close() {
      client.closed = true;
    },
  };

  for (let index = 0; index < history; index += 1) {
    append({ id: PROJECT_ID, kind: 'project' }, 'project.updated');
  }

  return {
    client,
    events,
    sent,
    uploads,
    attachmentSends,
    reactions,
    typing,
    read,
    created,
    catchUps,
    downloads,
    liveCount: () => live.size,
    /**
     * A file in the project that `download(id)` serves: `bytes`, after
     * `gate` (a promise) settles; `fail` throws instead. `totalBytes` is
     * the size Photon reports for it. Returns the attachment as a received
     * message lists it.
     */
    file(id, { bytes = Buffer.alloc(0), fileName = id, mimeType = 'application/octet-stream', isSticker = false, totalBytes = bytes.length, gate, fail } = {}) {
      files.set(id, { fileName, mimeType, bytes, totalBytes, gate, fail });
      return { id, kind: isSticker ? 'sticker' : 'attachment' };
    },
    /**
     * A text to the agent; returns its event, with `object` the message.
     * `replyTo` makes it an inline reply to that message
     * (`parentMessageId`). `attachments` are `file`'s.
     */
    receive({ from, text = 'hi', service = 'imessage', chat, at = Date.now(), attachments = [], replyTo, group = false } = {}) {
      messageCount += 1;
      const parts = [
        ...(text.length > 0 ? [{ type: 'text', format: 'plain', text }] : []),
        ...attachments.map((attachment) => ({ type: attachment.kind ?? 'attachment', attachmentId: attachment.id })),
      ];
      const content = parts.length === 1 ? parts[0] : { type: 'group', parts };
      const object = messageObject({
        id: `pho_msg_${messageCount}`, from, space: chat ?? spaceOf(from), content, parent: replyTo, at, platform: service, spaceKind: group ? 'group' : 'direct',
      });
      byId.set(object.id, object);
      return append(object);
    },
    /** A text the person sent before the agent was reading: in the space's history, never on the log. Returns its id. */
    theirsBefore({ from, text, at = Date.now() - 3_600_000 }) {
      messageCount += 1;
      const object = messageObject({ id: `before-${messageCount}`, from, space: spaceOf(from), content: { type: 'text', format: 'plain', text }, at });
      byId.set(object.id, object);
      return object.id;
    },
    /** `check()` true makes `recent` throw. */
    failLists(check) {
      failList = check;
    },
    /** A text the agent sent before this test, so a tapback has something to land on. Returns its id. */
    mine({ chat, text = 'Earlier.' }) {
      messageCount += 1;
      const object = messageObject({ id: `old-${messageCount}`, mine: true, space: chat, content: { type: 'text', format: 'plain', text }, at: Date.now() - 60_000 });
      byId.set(object.id, object);
      return object.id;
    },
    /**
     * A tapback (`reaction` { kind, emoji? }) or, with `sticker` (a
     * `file`), a placed sticker, put by `from` on the message `on`, as
     * Photon sends one: a received message whose content is a `reaction`
     * or `sticker`, naming the message in `parentMessageId`.
     */
    react({ from, on, reaction = { kind: 'love' }, sticker, chat, service = 'imessage', fromMe = false }) {
      messageCount += 1;
      const content = sticker
        ? { type: 'sticker', attachmentId: sticker.id }
        : reaction.kind === 'emoji'
          ? { type: 'reaction', kind: 'emoji', reaction: reaction.emoji }
          : { type: 'reaction', kind: 'native', reaction: reaction.kind };
      const object = messageObject({ id: `pho_msg_${messageCount}`, from, mine: fromMe, space: chat ?? spaceOf(from), content, parent: on, platform: service });
      return append(object);
    },
    /**
     * The person edits (`text`) or, with `unsent`, unsends their message
     * `on`, as a received `message.update` / `message.delete`. An edit also
     * changes what `message` returns for it.
     */
    change({ from, on, text, unsent = false, chat, service = 'imessage', at = Date.now(), fromMe = false }) {
      messageCount += 1;
      const content = unsent ? { type: 'message.delete' } : { type: 'message.update', content: { type: 'text', format: 'plain', text } };
      const known = byId.get(on);
      if (known) {
        byId.set(on, unsent
          ? { ...known, content: { type: 'text', format: 'plain', text: '' }, deletedAt: iso(at) }
          : { ...known, content: { type: 'text', format: 'plain', text } });
      }
      const object = messageObject({ id: `pho_msg_${messageCount}`, from, mine: fromMe, space: chat ?? spaceOf(from), content, parent: on, at, platform: service });
      return append(object);
    },
    /** Any other event in the project, such as a space changing. */
    other(type = 'space.updated') {
      return append({ id: 'pho_spc_x', kind: 'direct' }, type);
    },
    /** Hands an event already on the log to every live stream again, as Photon may after a reconnect. */
    redeliver(sequenceNumber) {
      const delivery = log.find((entry) => entry.seq === sequenceNumber);
      for (const stream of live) {
        stream.push(delivery);
      }
    },
    drop(error = new Error('connection reset')) {
      for (const stream of [...live]) {
        stream.fail(error);
      }
    },
    setOffline(error) {
      offline = error;
    },
    rejectNextCursor(error) {
      rejectCursor = error;
    },
    /**
     * Puts `handle` on the shared-line number `line`, as a Photon
     * assignment; `released` leaves it in the list as a released one.
     */
    assign(handle, line, { released = false } = {}) {
      assigned.push({ handle, line, released });
    },
    /** Releases `handle`'s assignments, which stay listed as released ones. */
    release(handle) {
      for (const row of assigned) {
        if (row.handle === handle) {
          row.released = true;
        }
      }
    },
    /** How many times the assignments were listed. */
    assignmentReads: () => assignmentReads,
    /** An error `assignments()` throws, `{ slowMs }` to answer that late, or undefined to clear. */
    failAssignments(mode) {
      failAssignment = mode;
    },
    /** The project has no agent user on iMessage yet. */
    withoutAgent() {
      noAgent = true;
    },
    /** `check()` throws `error` (a PhotonRefused, say) until cleared. */
    refuseKey(error) {
      refuseKey = error;
    },
    failSends(check) {
      failSend = check;
    },
    /** 'throw' makes markRead fail, 'hang' makes it never settle. */
    failMarkRead(mode) {
      failRead = mode;
    },
    failUploads(check) {
      failUpload = check;
    },
    failAttachments(check) {
      failAttachment = check;
    },
    /** `check('reaction' | 'sticker')` true makes a tapback or sticker send throw. */
    failReactions(check) {
      failReact = check;
    },
    failGets(check) {
      failGet = check;
    },
  };
};

/** A complete PNG of `width` x `height`, which core's imageDimensions reads. */
export const pngBytes = (width = 4, height = 3) => {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    return c >>> 0;
  });
  const crc = (bytes) => {
    let c = 0xffffffff;
    for (const byte of bytes) {
      c = crcTable[(c ^ byte) & 255] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const rows = Buffer.alloc((width * 3 + 1) * height, 90);
  for (let y = 0; y < height; y += 1) {
    rows[y * (width * 3 + 1)] = 0;
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};
