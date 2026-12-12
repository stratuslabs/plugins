import { PhotonStopped } from './photon.js';

/**
 * Reading one agent's Photon project, in order, without losing a text or
 * answering one twice.
 *
 * Photon numbers the project's events (`seq`) and keeps them for a while.
 * Each connection subscribes from where this agent's read position stands
 * and Photon sends everything after it, then carries on live. A dropped
 * connection reconnects with backoff from the last event handed over. An
 * event whose cursor was already handed over is skipped, and a message
 * delivered again after a reconnect has the same id, which the gateway
 * takes as a repeat.
 *
 * The very first start has no position. It subscribes from now on and
 * stores the cursor Photon acknowledges, so texts from before the agent
 * was on the line are history.
 *
 * Received messages, the tapbacks and stickers put on texts (`noticeOf`),
 * and texts edited or unsent (`changeOf`) are handed to `handle`
 * synchronously and in order (it dispatches before it awaits anything),
 * and settle when it resolves: 'settled' means done, 'kept' means read
 * again at the next start (the daemon was stopping, or the answer couldn't
 * be sent). The stored cursor moves only past settled events
 * (lib/cursor.js).
 *
 * A text sent more than `replayCapMs` ago is not answered: after a long
 * outage, a reply to a day-old text reads as a glitch. It is logged
 * instead.
 */

const RETRY_MS = [1000, 2000, 5000, 15_000, 30_000];
const HEALTHY_MS = 60_000;

const sleepFor = (ms, signal) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => {
    clearTimeout(timer);
    resolve();
  }, { once: true });
});

const timeOf = (value) => {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : Number.NaN;
};

const nonEmpty = (value) => typeof value === 'string' && value.length > 0;

/**
 * The person's received message an event carries, or undefined: the
 * agent's own messages, deliveries, and events of other kinds are not.
 */
const receivedOf = (event) => {
  if (event?.type !== 'message.received') {
    return undefined;
  }
  const message = event.data?.object;
  if (!message || message.status !== 'received' || message.sentBy?.kind !== 'human' || nonEmpty(message.deletedAt)) {
    return undefined;
  }
  return message;
};

/** What every message handed on carries, whatever it is. */
const common = (event, message, seq, lineKey) => ({
  sequence: seq,
  from: message.sentBy?.handle,
  service: message.platform ?? 'unknown',
  chatGuid: message.space?.id,
  group: typeof message.space?.kind === 'string' && message.space.kind !== 'direct',
  // The agent's own user in the space: who its answers are sent as.
  sender: message.receivedBy?.id,
  sentAt: timeOf(message.timestamps?.receivedAt ?? message.createdAt ?? event.timestamp),
  line: lineKey,
});

/** A message's parts: a group's, or the message's own content. */
const partsOf = (content) => (content?.type === 'group' && Array.isArray(content.parts) ? content.parts : [content]);

const FILE_PARTS = new Set(['attachment', 'sticker', 'voice']);

/**
 * The message a received event carries for the agent, or undefined when
 * there is none to answer. `replyTo` is the id of the text it answers,
 * when the person used Reply on one. A tapback, or a sticker placed on a
 * text, is a notice instead (`noticeOf`).
 */
export const messageOf = (event, lineKey, seq) => {
  const message = receivedOf(event);
  if (!message || noticeOf(event, lineKey, seq) || changeOf(event, lineKey, seq)) {
    return undefined;
  }
  const parts = partsOf(message.content);
  const text = parts.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n');
  // A sticker sent on its own is an image like any other (lib/attachments.js).
  const attachments = parts.filter((part) => FILE_PARTS.has(part?.type) && nonEmpty(part.attachmentId))
    .map((part) => ({ id: part.attachmentId, kind: part.type }));
  if (text.trim().length === 0 && attachments.length === 0) {
    return undefined;
  }
  const replyTo = message.parentMessageId;
  return {
    ...common(event, message, seq, lineKey),
    guid: message.id,
    ...(nonEmpty(replyTo) && replyTo !== message.id ? { replyTo } : {}),
    text,
    attachments,
  };
};

/**
 * A tapback or sticker someone put on a text, for the agent to hear of,
 * or undefined. Photon sends one as a received message whose content is
 * a `reaction` (an emoji, or `kind: 'native'` for an iMessage tapback by
 * name) or a `sticker`, naming the text in `parentMessageId`. Its `guid`
 * is the message's id, the same on every replay.
 */
export const noticeOf = (event, lineKey, seq) => {
  const message = receivedOf(event);
  const content = message?.content;
  const target = message?.parentMessageId;
  if (!nonEmpty(target) || (content?.type !== 'reaction' && content?.type !== 'sticker')) {
    return undefined;
  }
  let notice;
  let attachments = [];
  if (content.type === 'reaction') {
    if (!nonEmpty(content.reaction)) {
      return undefined;
    }
    notice = { target, reaction: content.kind === 'native' ? { kind: content.reaction } : { kind: 'emoji', emoji: content.reaction } };
  } else {
    const sticker = nonEmpty(content.attachmentId) ? { id: content.attachmentId, kind: 'sticker' } : null;
    notice = { target, sticker };
    attachments = sticker ? [sticker] : [];
  }
  return {
    ...common(event, message, seq, lineKey),
    guid: `notice:${message.id}`,
    notice,
    text: '',
    attachments,
  };
};

/**
 * A person editing or unsending one of their texts, for the adapter to
 * apply or tell the agent of, or undefined. Photon's schema carries each
 * as a received message naming the text in `parentMessageId`, with
 * `message.update` content (the new words) or `message.delete`. Whether
 * Photon sends them for iMessage is not documented. An edit that leaves
 * no words is nothing.
 */
export const changeOf = (event, lineKey, seq) => {
  const message = receivedOf(event);
  const content = message?.content;
  const target = message?.parentMessageId;
  if (!nonEmpty(target) || (content?.type !== 'message.update' && content?.type !== 'message.delete')) {
    return undefined;
  }
  let change;
  if (content.type === 'message.delete') {
    change = { target, unsent: true };
  } else {
    const text = partsOf(content.content).filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n');
    if (text.trim().length === 0) {
      return undefined;
    }
    change = { target, edited: text };
  }
  return {
    ...common(event, message, seq, lineKey),
    guid: `change:${message.id}`,
    change,
    text: '',
    attachments: [],
  };
};

export const createLineIntake = ({
  client,
  line,
  position,
  handle,
  label = line.key,
  log = () => {},
  warn = log,
  now = Date.now,
  replayCapMs = 24 * 3_600_000,
  retryMs = RETRY_MS,
}) => {
  const stopController = new AbortController();
  let streams = new Set();
  let running;

  const stored = position.get();
  // Everything at or before `cursor` is settled; `settled` holds the ones
  // after it that are too. Undefined until the first start has seeded it.
  let cursor = stored?.cursor;
  const settled = new Set(stored?.settled ?? []);
  // The newest event handed over (or skipped) by this process.
  let handedThrough = cursor;
  // Handed over, not yet settled.
  const open = new Set();
  // 'kept' ones stay open, holding the cursor, until the next start.
  const kept = new Set();
  const answering = new Set();

  const save = () => {
    try {
      position.set({ cursor, settled: [...settled].sort((a, b) => a - b) });
    } catch (error) {
      warn(`imessage-photon: ${label}: could not save the read position: ${error.message}`);
    }
  };

  const advance = () => {
    const floor = open.size > 0 ? Math.min(...open) - 1 : handedThrough;
    if (floor > cursor) {
      cursor = floor;
      for (const sequence of settled) {
        if (sequence <= cursor) {
          settled.delete(sequence);
        }
      }
    }
    save();
  };

  const settle = (sequence) => {
    open.delete(sequence);
    settled.add(sequence);
    advance();
  };

  const take = ({ event, seq: sequence }) => {
    if (!Number.isSafeInteger(sequence) || sequence <= handedThrough) {
      return;
    }
    handedThrough = sequence;
    if (settled.has(sequence)) {
      return;
    }
    const message = messageOf(event, line.key, sequence) ?? noticeOf(event, line.key, sequence) ?? changeOf(event, line.key, sequence);
    if (!message) {
      settle(sequence);
      return;
    }
    if (Number.isFinite(message.sentAt) && now() - message.sentAt > replayCapMs) {
      log(`imessage-photon: ${label}: not answering event ${sequence}, sent ${Math.round((now() - message.sentAt) / 3_600_000)}h ago, before the catch-up limit.`);
      settle(sequence);
      return;
    }
    open.add(sequence);
    let answered;
    try {
      answered = Promise.resolve(handle(message));
    } catch (error) {
      answered = Promise.reject(error);
    }
    const tracked = answered.then((outcome) => {
      if (outcome === 'kept') {
        kept.add(sequence);
        return;
      }
      settle(sequence);
    }, (error) => {
      // A bug, not a refusal: settled, so one bad message can't hold the
      // line forever, and said.
      warn(`imessage-photon: ${label}: handling event ${sequence} failed: ${error?.message ?? String(error)}`);
      settle(sequence);
    }).finally(() => answering.delete(tracked));
    answering.add(tracked);
  };

  const closeAll = async () => {
    const closing = [...streams];
    streams = new Set();
    await Promise.allSettled(closing.map((stream) => stream.close?.()));
  };

  const connectOnce = async () => {
    // A saved cursor resumes after it. With none, Photon sends events from
    // now on, and the cursor it acknowledges is where this agent starts.
    // (A cursor of 0, before the project's first event, can't replay: an
    // event that comes while the stream is down is missed.)
    const stream = client.events({ startSeq: handedThrough ?? 0 });
    streams.add(stream);
    try {
      const startSeq = await stream.started;
      if (cursor === undefined) {
        cursor = startSeq;
        handedThrough = startSeq;
        settled.clear();
        save();
        log(`imessage-photon: ${label}: first start; texts before event ${startSeq} are history.`);
      }
      for await (const delivery of stream) {
        if (stopController.signal.aborted) {
          return;
        }
        take(delivery);
      }
      if (!stopController.signal.aborted) {
        throw new Error('Photon closed the event stream');
      }
    } finally {
      streams.delete(stream);
      await stream.close?.();
    }
  };

  const loop = async () => {
    let failures = 0;
    while (!stopController.signal.aborted) {
      const startedAt = now();
      try {
        await connectOnce();
        if (stopController.signal.aborted) {
          break;
        }
      } catch (error) {
        if (stopController.signal.aborted) {
          break;
        }
        if (error instanceof PhotonStopped) {
          warn(`imessage-photon: ${label}: ${error.message}. Not reading iMessage until the daemon restarts.`);
          break;
        }
        if (now() - startedAt >= HEALTHY_MS) {
          failures = 0;
        }
        const delay = Number.isSafeInteger(error?.retryAfterMs) ? error.retryAfterMs : retryMs[Math.min(failures, retryMs.length - 1)];
        failures += 1;
        (failures === 1 || failures % 10 === 0 ? warn : log)(`imessage-photon: ${label}: the Photon connection dropped (${error?.message ?? String(error)}); reconnecting in ${Math.round(delay / 1000)}s.`);
        await sleepFor(delay, stopController.signal);
      }
    }
  };

  return {
    start() {
      running ??= loop();
      return running;
    },
    async stop() {
      stopController.abort();
      await closeAll();
      await running;
      // Turns under way end as the gateway stops; what they settle is saved.
      await Promise.allSettled([...answering]);
      if (cursor !== undefined) {
        save();
      }
    },
    status: () => ({
      line: line.key,
      cursor,
      handedThrough,
      open: [...open].sort((a, b) => a - b),
      kept: [...kept].sort((a, b) => a - b),
    }),
  };
};
