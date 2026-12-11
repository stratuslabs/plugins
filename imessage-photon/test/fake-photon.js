import { deflateSync } from 'node:zlib';

/**
 * A stand-in Photon line with the parts of the Advanced iMessage SDK's
 * client the channel uses: a numbered, durable event log replayed by
 * `events.catchUp(since)`, live `messages.subscribeEvents()` streams,
 * `messages.sendText` and `messages.sendAttachment` (recording the
 * clientMessageId, and a text's `replyTo`, `formatting`, `effect` and
 * `enableLinkPreview`, and dropping a repeat of one,
 * as Photon does),
 * `attachments.upload`, `chats.create`, `chats.setTyping`,
 * `chats.markRead` and `attachments.downloadStream` (a header frame, then
 * the file's bytes in chunks, then a Live Photo's video if it has one),
 * `messages.get` and `messages.listInChat` over the texts sent and
 * received, and `messages.setReaction` and `messages.placeSticker`
 * (recorded like sends, a repeated clientMessageId dropped).
 *
 * `receive` appends a received message to the log and pushes it to every
 * live stream; `drop` fails the live streams, as a lost connection does;
 * `offline` makes new streams fail until it is cleared.
 */

class LiveStream {
  constructor(onClose) {
    this.queue = [];
    this.waiting = undefined;
    this.done = false;
    this.error = undefined;
    this.onClose = onClose;
  }

  push(event) {
    if (this.done) {
      return;
    }
    if (this.waiting) {
      const { resolve } = this.waiting;
      this.waiting = undefined;
      resolve({ value: event, done: false });
    } else {
      this.queue.push(event);
    }
  }

  fail(error) {
    if (this.done) {
      return;
    }
    this.error = error;
    if (this.waiting) {
      const { reject } = this.waiting;
      this.waiting = undefined;
      this.done = true;
      this.onClose(this);
      reject(error);
    }
  }

  async close() {
    if (this.done) {
      return;
    }
    this.done = true;
    this.onClose(this);
    if (this.waiting) {
      const { resolve } = this.waiting;
      this.waiting = undefined;
      resolve({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.queue.length > 0) {
          return Promise.resolve({ value: this.queue.shift(), done: false });
        }
        if (this.error) {
          this.done = true;
          this.onClose(this);
          return Promise.reject(this.error);
        }
        if (this.done) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve, reject) => {
          this.waiting = { resolve, reject };
        });
      },
      return: async () => {
        await this.close();
        return { value: undefined, done: true };
      },
    };
  }
}

/** One download of a file `file(...)` registered: frames as Photon streams them, and closable mid-way. */
const downloadOf = (file, record) => {
  let closed = false;
  let wakeClosed;
  const closedNow = new Promise((resolve) => {
    wakeClosed = resolve;
  });
  return {
    async close() {
      closed = true;
      record.closed = true;
      wakeClosed();
    },
    async *[Symbol.asyncIterator]() {
      if (!file) {
        throw new Error('NOT_FOUND: no such attachment: test');
      }
      if (file.gate) {
        // A real download holds a socket open while it waits; so does this,
        // or a test waiting on it would end with the event loop.
        const socket = setInterval(() => {}, 1000);
        try {
          await Promise.race([file.gate, closedNow]);
        } finally {
          clearInterval(socket);
        }
      }
      if (closed) {
        return;
      }
      if (file.fail) {
        throw file.fail;
      }
      yield { type: 'header', info: file.info };
      for (let at = 0; at < file.bytes.length; at += file.chunk) {
        if (closed) {
          return;
        }
        record.sent += Math.min(file.chunk, file.bytes.length - at);
        yield { type: 'primaryChunk', data: file.bytes.subarray(at, at + file.chunk) };
      }
      if (file.companion) {
        yield { type: 'companionChunk', data: file.companion };
      }
    },
  };
};

const replayOf = (events, since, { reject, onOpen } = {}) => {
  let closed = false;
  const stream = {
    async close() {
      closed = true;
    },
    async *[Symbol.asyncIterator]() {
      onOpen?.();
      if (reject) {
        throw reject;
      }
      for (const event of events.filter((entry) => entry.sequence > (since ?? 0))) {
        if (closed) {
          return;
        }
        yield event;
      }
      yield { type: 'catchup.complete', headSequence: events.at(-1)?.sequence ?? 0 };
    },
  };
  return stream;
};

export const createFakePhoton = () => {
  const events = [];
  const live = new Set();
  const sent = [];
  const typing = [];
  const read = [];
  const created = [];
  const catchUps = [];
  const files = new Map();
  const downloads = [];
  const seenIds = new Set();
  const uploads = [];
  const attachmentSends = [];
  // guid -> a text on the line, sent or received, as messages.get returns it.
  const byGuid = new Map();
  const reactions = [];
  let failReact = () => false;
  let failGet = () => false;
  let failList = () => false;
  let failUpload = () => false;
  let failAttachment = () => false;
  let sequence = 0;
  let guid = 0;
  let offline;
  let rejectCursor;
  let failSend = () => false;
  let failRead;
  let duringCatchUp;

  const client = {
    events: {
      catchUp: (since) => {
        catchUps.push(since);
        const reject = rejectCursor && since !== 0 ? rejectCursor : undefined;
        if (reject) {
          rejectCursor = undefined;
        }
        const onOpen = duringCatchUp;
        duringCatchUp = undefined;
        return replayOf(events, since, { reject: offline ?? reject, onOpen });
      },
    },
    messages: {
      subscribeEvents: () => {
        const stream = new LiveStream((closed) => live.delete(closed));
        if (offline) {
          stream.fail(offline);
        } else {
          live.add(stream);
        }
        return stream;
      },
      sendText: async (chat, text, options = {}) => {
        const failure = failSend(chat, text, options);
        if (failure === true) {
          throw new Error('Photon refused the send: test');
        }
        const repeat = options.clientMessageId !== undefined && seenIds.has(options.clientMessageId);
        if (!repeat) {
          if (options.clientMessageId) {
            seenIds.add(options.clientMessageId);
          }
          sent.push({
            chat,
            text,
            clientMessageId: options.clientMessageId,
            ...(options.replyTo !== undefined ? { replyTo: options.replyTo } : {}),
            ...(options.formatting !== undefined ? { formatting: options.formatting } : {}),
            ...(options.effect !== undefined ? { effect: options.effect } : {}),
            ...(options.enableLinkPreview !== undefined ? { enableLinkPreview: options.enableLinkPreview } : {}),
          });
          const mine = `out-${sent.length}`;
          byGuid.set(mine, { guid: mine, chatGuids: [chat], isFromMe: true, dateCreated: new Date(), content: { text, attachments: [] } });
        }
        if (failure === 'after') {
          // Photon took it, and the answer was lost on the way back.
          throw new Error('deadline exceeded: test');
        }
        return { guid: repeat ? 'repeat' : `out-${sent.length}` };
      },
      sendAttachment: async (chat, attachment, options = {}) => {
        attachmentSends.push({ chat, attachment, clientMessageId: options.clientMessageId });
        const upload = uploads.find((entry) => entry.guid === attachment);
        if (!upload) {
          throw new Error(`no attachment ${attachment}: test`);
        }
        if (failAttachment(chat, upload.fileName) === true) {
          throw new Error('Photon refused the attachment: test');
        }
        const repeat = options.clientMessageId !== undefined && seenIds.has(options.clientMessageId);
        if (!repeat) {
          if (options.clientMessageId) {
            seenIds.add(options.clientMessageId);
          }
          sent.push({ chat, fileName: upload.fileName, data: upload.data, clientMessageId: options.clientMessageId });
        }
        return { guid: repeat ? 'repeat' : `out-${sent.length}` };
      },
      get: async (messageGuid) => {
        if (failGet(messageGuid) === true) {
          throw new Error('Photon refused get: test');
        }
        const found = byGuid.get(messageGuid);
        if (!found) {
          throw new Error(`NOT_FOUND: no message ${messageGuid}: test`);
        }
        return found;
      },
      listInChat: async (chat, filter = {}) => {
        if (failList() === true) {
          throw new Error('Photon refused the list: test');
        }
        const messages = [...byGuid.values()]
          .filter((message) => message.chatGuids.includes(chat))
          .filter((message) => filter.isFromMe === undefined || message.isFromMe === filter.isFromMe)
          .slice(-(filter.pageSize ?? 100));
        // Oldest first, as a page may come: the plugin must not rely on the order.
        return { messages };
      },
      setReaction: async (chat, message, reaction, isSet, options = {}) => {
        if (failReact('reaction') === true) {
          throw new Error('Photon refused the tapback: test');
        }
        const repeat = options.clientMessageId !== undefined && seenIds.has(options.clientMessageId);
        if (!repeat) {
          if (options.clientMessageId) {
            seenIds.add(options.clientMessageId);
          }
          reactions.push({ chat, message, reaction, isSet, clientMessageId: options.clientMessageId });
        }
        return { guid: `reaction-${reactions.length}` };
      },
      placeSticker: async (chat, message, sticker, placement, options = {}) => {
        if (failReact('sticker') === true) {
          throw new Error('Photon refused the sticker: test');
        }
        const upload = uploads.find((entry) => entry.guid === sticker);
        if (!upload) {
          throw new Error(`no attachment ${sticker}: test`);
        }
        const repeat = options.clientMessageId !== undefined && seenIds.has(options.clientMessageId);
        if (!repeat) {
          if (options.clientMessageId) {
            seenIds.add(options.clientMessageId);
          }
          reactions.push({ chat, message, sticker: upload.fileName, data: upload.data, placement, clientMessageId: options.clientMessageId });
        }
        return { guid: `sticker-${reactions.length}` };
      },
    },
    attachments: {
      upload: async ({ fileName, data }) => {
        if (failUpload(fileName) === true) {
          throw new Error('Photon refused the upload: test');
        }
        const guid = `att-${uploads.length + 1}`;
        uploads.push({ guid, fileName, data: Buffer.from(data) });
        return { attachment: { guid, fileName, mimeType: 'application/octet-stream', totalBytes: data.length } };
      },
      downloadStream: (guid) => {
        const record = { guid, sent: 0, closed: false };
        downloads.push(record);
        return downloadOf(files.get(guid), record);
      },
    },
    chats: {
      create: async ([handle]) => {
        created.push(handle);
        return { chat: { guid: `any;-;${handle}` } };
      },
      setTyping: async (chat, on) => {
        typing.push([chat, on]);
      },
      markRead: async (chat) => {
        if (failRead === 'hang') {
          return new Promise(() => {});
        }
        if (failRead === 'throw') {
          throw new Error('Photon refused markRead: test');
        }
        read.push(chat);
        return undefined;
      },
    },
    closed: false,
    async close() {
      client.closed = true;
    },
  };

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
     * A file on the line that `attachments.downloadStream(guid)` serves:
     * `bytes` in `chunk`-sized frames, after `gate` (a promise) settles;
     * `fail` throws instead; `companion` is a Live Photo's video. Returns
     * the attachment as a received message lists it.
     */
    file(guid, { bytes = Buffer.alloc(0), fileName = guid, mimeType = 'application/octet-stream', isSticker = false, totalBytes = bytes.length, chunk = 64 * 1024, gate, fail, companion } = {}) {
      const info = { guid, fileName, mimeType, isSticker, isHidden: false, isOutgoing: false, totalBytes, transferState: 'finished', uti: 'public.data' };
      files.set(guid, { info, bytes, chunk, gate, fail, companion });
      return info;
    },
    /**
     * A text to the line; returns its event. `replyTo` makes it an inline
     * reply to that text (`replyTargetGuid`); `threadOriginator` sets the
     * thread's first text (`threadOriginatorGuid`) as well or instead.
     */
    receive({ from, text = 'hi', service = 'iMessage', chat, at = Date.now(), attachments = [], fromMe = false, replyTo, threadOriginator } = {}) {
      sequence += 1;
      guid += 1;
      const chatGuid = chat ?? `any;-;${from}`;
      const event = {
        type: 'message.received',
        sequence,
        chatGuid,
        isFromMe: fromMe,
        occurredAt: new Date(at),
        message: {
          guid: `msg-${guid}`,
          chatGuids: [chatGuid],
          isFromMe: fromMe,
          isSystemMessage: false,
          isServiceMessage: false,
          dateCreated: new Date(at),
          content: { text, attachments, formatting: [], mentions: [] },
          sender: from ? { address: from, service } : undefined,
          ...(replyTo !== undefined ? { replyTargetGuid: replyTo } : {}),
          ...(threadOriginator !== undefined ? { threadOriginatorGuid: threadOriginator, threadOriginatorPart: '0:0:1' } : {}),
        },
      };
      byGuid.set(event.message.guid, event.message);
      events.push(event);
      for (const stream of live) {
        stream.push(event);
      }
      return event;
    },
    /** A text the person sent before the agent was reading the line: in the chat's history, never on the log. Returns its guid. */
    theirsBefore({ from, text, at = Date.now() - 3_600_000 }) {
      guid += 1;
      const oldGuid = `before-${guid}`;
      byGuid.set(oldGuid, { guid: oldGuid, chatGuids: [`any;-;${from}`], isFromMe: false, dateCreated: new Date(at), content: { text, attachments: [] }, sender: { address: from, service: 'iMessage' } });
      return oldGuid;
    },
    /** `check()` true makes messages.listInChat throw. */
    failLists(check) {
      failList = check;
    },
    /** A text the agent sent before this test, so a tapback has something to land on. Returns its guid. */
    mine({ chat, text = 'Earlier.' }) {
      guid += 1;
      const mineGuid = `old-${guid}`;
      byGuid.set(mineGuid, { guid: mineGuid, chatGuids: [chat], isFromMe: true, dateCreated: new Date(Date.now() - 60_000), content: { text, attachments: [] } });
      return mineGuid;
    },
    /**
     * A tapback (`reaction` { kind, emoji? }) or, with `sticker` (an
     * attachment from `file`), a placed sticker, put by `from` on the text
     * `on`, as Photon's change event (`message.reactionAdded` or
     * `message.stickerPlaced`) or, with `asRow`, as the tapback row a
     * received message carries. `removed` takes a tapback off.
     */
    react({ from, on, reaction = { kind: 'love' }, sticker, chat, asRow = false, removed = false, fromMe = false, service = 'iMessage' }) {
      sequence += 1;
      const chatGuid = chat ?? `any;-;${from}`;
      const actor = from ? { address: from, service } : undefined;
      let event;
      if (asRow) {
        guid += 1;
        event = {
          type: 'message.received',
          sequence,
          chatGuid,
          isFromMe: fromMe,
          occurredAt: new Date(),
          message: {
            guid: `row-${guid}`,
            chatGuids: [chatGuid],
            isFromMe: fromMe,
            isSystemMessage: false,
            isServiceMessage: false,
            dateCreated: new Date(),
            content: { text: '', attachments: sticker ? [sticker] : [], formatting: [], mentions: [] },
            sender: actor,
            reaction: sticker ? { kind: 'sticker' } : reaction,
            reactionTargetGuid: on,
            reactionSelected: !removed,
          },
        };
      } else if (sticker) {
        event = { type: 'message.stickerPlaced', sequence, chatGuid, isFromMe: fromMe, actor, occurredAt: new Date(), messageGuid: on, sticker, placement: { x: 0.5, y: 0.5 } };
      } else {
        event = { type: removed ? 'message.reactionRemoved' : 'message.reactionAdded', sequence, chatGuid, isFromMe: fromMe, actor, occurredAt: new Date(), messageGuid: on, reaction };
      }
      events.push(event);
      for (const stream of live) {
        stream.push(event);
      }
      return event;
    },
    /**
     * The person edits (`text`) or, with `unsent`, unsends their text `on`,
     * as Photon's `message.edited` / `message.unsent` change event. An edit
     * also changes what `messages.get` returns for that text.
     */
    change({ from, on, text, unsent = false, chat, fromMe = false, service = 'iMessage', at = Date.now() }) {
      sequence += 1;
      const chatGuid = chat ?? `any;-;${from}`;
      const actor = from ? { address: from, service } : undefined;
      const event = unsent
        ? { type: 'message.unsent', sequence, chatGuid, isFromMe: fromMe, actor, occurredAt: new Date(at), messageGuid: on, retractedAt: new Date(at) }
        : { type: 'message.edited', sequence, chatGuid, isFromMe: fromMe, actor, occurredAt: new Date(at), messageGuid: on, content: { text, attachments: [], formatting: [], mentions: [] }, editedAt: new Date(at) };
      const known = byGuid.get(on);
      if (known) {
        byGuid.set(on, unsent ? { ...known, content: { text: '', attachments: [] }, dateRetracted: new Date(at) } : { ...known, content: { ...known.content, text }, dateEdited: new Date(at) });
      }
      events.push(event);
      for (const stream of live) {
        stream.push(event);
      }
      return event;
    },
    /** Any other event on the line, such as a read receipt. */
    other(type = 'message.read') {
      sequence += 1;
      const event = { type, sequence, chatGuid: 'any;-;x@y.zz', isFromMe: false, occurredAt: new Date(), messageGuid: 'm' };
      events.push(event);
      for (const stream of live) {
        stream.push(event);
      }
      return event;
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
    failSends(check) {
      failSend = check;
    },
    /** 'throw' makes chats.markRead fail, 'hang' makes it never settle. */
    failMarkRead(mode) {
      failRead = mode;
    },
    failUploads(check) {
      failUpload = check;
    },
    failAttachments(check) {
      failAttachment = check;
    },
    /** `check('reaction' | 'sticker')` true makes setReaction or placeSticker throw. */
    failReactions(check) {
      failReact = check;
    },
    failGets(check) {
      failGet = check;
    },
    /** Runs `fn` as the next catch-up starts, before it reads the log: what it adds is in both streams. */
    onNextCatchUp(fn) {
      duringCatchUp = fn;
    },
  };
};

/** A token endpoint that answers like Spectrum's, counting calls. */
export const fakeTokenFetch = ({ type = 'shared', expiresIn = 3600, status = 200, lines = { 'line-1': '+15550001111' } } = {}) => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (status !== 200) {
      return { ok: false, status, json: async () => ({ code: 'UNAUTHORIZED', message: 'Invalid project credentials' }) };
    }
    const data = type === 'shared'
      ? { type: 'shared', token: `shared-token-${calls.length}`, expiresIn }
      : { type: 'dedicated', auth: Object.fromEntries(Object.keys(lines).map((id) => [id, `token-${id}-${calls.length}`])), numbers: lines, expiresIn };
    return { ok: true, status: 200, json: async () => ({ succeed: true, data }) };
  };
  return { fetch, calls };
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
