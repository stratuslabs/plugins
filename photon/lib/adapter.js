import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

import { filePathsOf, turnFailureFor, turnFilesFor } from '@stratusagent/core';

import { admit, idempotencyKeyFor, sessionIdFor } from './admission.js';
import { defaultConvertImage, readAttachments, userMessageFor } from './attachments.js';
import { createFileSaver } from './saved.js';
import { newCode, outcomeText, parseAnswer, promptText, WRONG_ANSWER_LIMIT } from './approvals.js';
import { handleFor } from './config.js';
import { createCursorStore } from './cursor.js';
import { readOwnFile } from './files.js';
import { maskHandle, normalizeHandle } from './handles.js';
import { createLineIntake } from './intake.js';
import { createPhotonClient, PhotonRefused } from './photon.js';
import { bubblesOf, formattedTextsOf, isOneEmoji, splitMessages } from './text.js';

export const CHANNEL = 'photon';

const SEND_RETRY_MS = [2000, 10_000, 30_000];

/** What an agent without a Photon 2.0 project stored is told to store. */
export const STORE_2_0 = 'it needs a Photon 2.0 project: store its id (pho_prj_…) and an API key with `stratus channel set photon --agent <id> projectId apiKey`. A Photon 1.0 project needs @stratusagent/plugin-imessage-photon 0.2.';
const START_RETRY_MS = [5000, 15_000, 60_000, 300_000];

const sleepFor = (ms, signal) => new Promise((resolve) => {
  if (signal.aborted) {
    resolve();
    return;
  }
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => {
    clearTimeout(timer);
    resolve();
  }, { once: true });
});

/** Waits for `promise` to settle, at most `ms`, or until `signal` aborts; never rejects. */
const waitAtMost = (promise, ms, signal) => new Promise((resolve) => {
  let timer;
  const done = () => {
    clearTimeout(timer);
    signal.removeEventListener('abort', done);
    resolve();
  };
  timer = setTimeout(done, ms);
  signal.addEventListener('abort', done, { once: true });
  if (signal.aborted) {
    done();
  }
  promise.then(done, done);
});

/**
 * What a turn said, in order: the text of each assistant message from the
 * user message carrying `key` up to the next turn's (core's `carriesKey`
 * and `startsTurn`, which `turnReplyFor` reads by). Core's loop records
 * each text of a response as a message of its own, so the words written
 * before a tool call are here, and the answer last. A provider that runs
 * its own tool loop records only its answer. With no message carrying the
 * key (a host that ignores keys), the newest turn's.
 */
const saidIn = (session, key) => {
  const messages = session?.messages ?? [];
  const startsTurn = (message) => message.role === 'user' && message.steered !== true;
  let start = messages.findLastIndex((message) => message.role === 'user'
    && (message.idempotencyKey === key || message.absorbedKeys?.includes(key) === true));
  if (start < 0) {
    start = messages.findLastIndex(startsTurn);
  }
  const next = messages.findIndex((message, index) => index > start && startsTurn(message));
  return messages.slice(start + 1, next < 0 ? undefined : next)
    .filter((message) => message.role === 'assistant' && typeof message.content === 'string' && message.content.trim().length > 0)
    .map((message) => message.content);
};

/**
 * The keys of the texts a turn took in: the one it started on and any
 * absorbed into it, merged or steered in at a tool step (core's
 * `absorbedKeys`).
 */
const carriedIn = (session, key) => {
  const start = (session?.messages ?? []).findLast((message) => message.role === 'user'
    && (message.idempotencyKey === key || message.absorbedKeys?.includes(key) === true));
  return start ? [start.idempotencyKey, ...(start.absorbedKeys ?? [])].filter((carried) => typeof carried === 'string') : [];
};

/** Epoch ms of a Photon timestamp, 0 when there is none, so a list sorts without NaN. */
const timeOf = (value) => {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : 0;
};

/** The words of a Photon message's content: its text, or a group's text parts. */
const wordsOf = (content) => (content?.type === 'group' && Array.isArray(content.parts) ? content.parts : [content])
  .filter((part) => part?.type === 'text' && typeof part.text === 'string')
  .map((part) => part.text)
  .join('\n');

/** Whether a Photon message's content holds a file. */
const hasFile = (content) => (content?.type === 'group' && Array.isArray(content.parts) ? content.parts : [content])
  .some((part) => part?.type === 'attachment' || part?.type === 'voice');

/**
 * Whether Photon refused a send for good (4xx), so trying it again as it
 * is would only be refused again. A key Photon has seen with another
 * request is not a refusal: see `sentBefore`.
 */
const refused = (error) => Number.isInteger(error?.status) && error.status >= 400 && error.status < 500
  && error.status !== 409 && error.status !== 429 && !sentBefore(error);

/**
 * Photon has an earlier send under this idempotency key with a different
 * body: the text went out before (a restart attaching it differently, say).
 */
const sentBefore = (error) => error?.code === 'IDEMPOTENCY_KEY_REUSED';

/** A short digest of something said, for the ids of its texts. */
const digestOf = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);

/** How long a tapback waits to learn which text it was on before it goes without the quote. */
const LOOKUP_TIMEOUT_MS = 10_000;

/** How long a tapback Photon reported twice (a row and a change event) is known, to be told once. */
const NOTICE_SEEN_MS = 120_000;

/**
 * How long what a runtime turn texted is remembered against a text's own
 * delivery finding that turn finished: the delivery is queued on the
 * session right behind the turn, so it comes back within moments.
 */
const AHEAD_KEPT_MS = 10 * 60_000;

/** How many of a person's texts the plugin remembers for the agent's tapbacks. */
const HEARD_KEPT = 30;

/** The most of a text a tapback's note quotes. */
const QUOTE_MAX = 160;

const TAPBACK_FACES = Object.freeze({ love: '❤️', like: '👍', dislike: '👎', laugh: '😂', emphasize: '‼️', question: '❓' });

/** A text, quoted short on one line. */
export const quoteOf = (text) => {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > QUOTE_MAX ? `${flat.slice(0, QUOTE_MAX - 1).trimEnd()}…` : flat;
};

/**
 * What the agent is told of a tapback or sticker on its text: which, and
 * on what, said as a note rather than as words the person typed. `target`
 * is the text it was on, undefined when Photon couldn't say. An "emoji"
 * that isn't one emoji is named as an emoji, never quoted: it is what
 * someone else chose, and words in it could pass for the note.
 */
export const noticeText = (notice, target, { hasImage = false } = {}) => {
  const on = typeof target === 'string' ? `your text: "${quoteOf(target)}"` : undefined;
  if (notice.reaction) {
    const { kind, emoji } = notice.reaction;
    let named;
    if (kind === 'emoji') {
      named = isOneEmoji(emoji) ? emoji : 'an emoji';
    } else {
      named = TAPBACK_FACES[kind] ? `${TAPBACK_FACES[kind]} (${kind})` : 'a tapback';
    }
    return on ? `[They reacted ${named} to ${on}]` : `[They reacted ${named} to one of your texts.]`;
  }
  const image = hasImage ? ' It is attached as an image.' : '';
  return `[They put a sticker on ${on ? `${on}.` : 'one of your texts.'}${image}]`;
};

/**
 * What the agent is told ahead of an inline reply's words: the text it
 * answers, the agent's or the person's own, or that Photon couldn't say.
 * `target` is `targetOf`'s.
 */
export const replyNote = (target) => {
  if (!target) {
    return "[Replying to an earlier text that couldn't be looked up.]";
  }
  if (target.text === undefined) {
    return target.mine ? '[Replying to a photo or file you sent.]' : '[Replying to a photo or file they sent earlier.]';
  }
  return `[Replying to ${target.mine ? 'your text' : 'their own earlier text'}: "${quoteOf(target.text)}"]`;
};

/**
 * How long a line's start waits for its shared-line assignments before it
 * reads texts without them (the read carries on and serves later texts).
 * A text itself never waits for them.
 */
export const LINE_LOOKUP_MS = 3000;
/** How long a list of assignments is trusted before it is read again. */
const LINES_KEPT_MS = 3_600_000;
/** The least time between two reads of the list for someone it lacks. */
const LINES_RETRY_MS = 60_000;

/**
 * What the agent is told ahead of a person's words on a shared line: the
 * pool number that person texts it on, which differs from person to
 * person, so a contact card or a "text me at" carries the right one.
 * `line` is an E.164 number Photon assigned, never text anyone typed.
 */
export const lineNote = (line) => `[They text you at ${line}: your number in this chat.]`;

/**
 * What the agent is told when the person edits or unsends a text whose turn
 * already started: the text as it was, when this process heard it (`was`),
 * and an edit's new words on their own line after the note, as an inline
 * reply's are.
 */
export const changeText = (change, was) => {
  const quoted = typeof was === 'string' && was.trim().length > 0 ? quoteOf(was) : undefined;
  if (change.unsent) {
    return quoted ? `[They unsent their text: "${quoted}"]` : '[They unsent an earlier text.]';
  }
  return `${quoted ? `[They edited their text "${quoted}". It now reads:]` : '[They edited an earlier text. It now reads:]'}\n${change.edited}`;
};

/**
 * The one key a tapback or sticker is known by, however Photon reported
 * it. A sticker is known by its attachment too, so two different stickers
 * on one text are two.
 */
const noticeKeyOf = (agentId, from, message) => {
  const { target, reaction, sticker } = message.notice;
  return [agentId, from, message.chatGuid, target, reaction ? `${reaction.kind}:${reaction.emoji ?? ''}` : `sticker:${sticker?.id ?? ''}`].join('|');
};

/** A text with no files: nothing to read before its turn. */
const NO_FILES = Object.freeze({ images: [], texts: [], unread: [], stickers: 0 });

/**
 * The files a turn's tool results named (`turnFilesFor`), in the order
 * they were made, each path once, at its last mention: a path named twice
 * in one turn was written again in between, and only the last version is
 * still there. Each carries a key from its place in the transcript, which
 * is the same when the turn is answered again after a restart.
 */
const turnFiles = (session, idempotencyKey) => {
  const counted = new Map();
  const keyed = turnFilesFor(session, idempotencyKey).map((file) => {
    const index = counted.get(file.position) ?? 0;
    counted.set(file.position, index + 1);
    return { ...file, key: `${idempotencyKey}:file:${file.position}:${index}` };
  });
  return keyed.filter((file, index) => !keyed.slice(index + 1).some((later) => later.path === file.path));
};

/**
 * Why `to` reaches no one: not a handle, and not the name of anyone
 * `allowed` lets the agent reach, whose names are listed when it has any.
 */
const notAHandle = (agentId, agent, to, allowed) => {
  const names = [...agent.names].filter(([person]) => allowed(person)).map(([, name]) => name);
  return names.length > 0
    ? `${JSON.stringify(to)} is not an iMessage handle or the name of someone ${agentId} can text (${names.join(', ')}).`
    : `${JSON.stringify(to)} is not an iMessage handle: use an Apple ID email or a phone number like +15551234567.`;
};

/**
 * The iMessage channel adapter over Photon's hosted lines. Each agent has
 * its own Photon project (its transport secrets); each line of it is read
 * by lib/intake.js, which hands received texts here in order. A text is
 * admitted or refused, dispatched to the gateway with a key that makes a
 * repeat harmless, and answered as plain text in the chat it came from,
 * on the line it came in on.
 *
 * Approvals go to the agent's approvers by text with a code, and an
 * approver's "stop" ends the turn under way in their conversation, as in
 * the local iMessage plugin. Who can be texted first (`resolveOutbound`,
 * for `message.send` and schedules) is the agent's principals and
 * approvers.
 */
export const createPhotonAdapter = ({
  config,
  secrets,
  stateDirectory,
  connect = createPhotonClient,
  fetch,
  log = () => {},
  warn = log,
  now = Date.now,
  sendRetryMs = SEND_RETRY_MS,
  startRetryMs = START_RETRY_MS,
  retryMs,
  random,
  convertImage = defaultConvertImage,
  workspaces,
  lineLookupMs = LINE_LOOKUP_MS,
}) => {
  // A principal's texted files are saved to the agent's workspace, when the
  // host hands plugins one to write in (PluginContext.workspaces).
  const saveFile = typeof workspaces?.prepare === 'function' ? createFileSaver({ workspaces, now }) : undefined;
  // agentId -> { agent, lines: Map(projectId -> { line, client, intake }), chats: routes (handle -> { line, chatGuid: space id, sender: agent user }), kept across restarts }
  const running = new Map();
  // requestId -> an approval request put to approvers by text, while it is pending.
  const asks = new Map();
  // sessionId -> the AbortControllers of turns this adapter dispatched there and is waiting on.
  const turns = new Map();
  // sessionId -> the speakers of turns this adapter dispatched there, oldest first.
  const speaking = new Map();
  const toldStopped = new WeakSet();
  // sessionId -> the stop an approver's "stop" there last sent the turns
  // the runtime runs on it (`abortTurns`), which fail with its reason: told
  // as "Stopped.", once with the turns of texts the same stop ended.
  const runtimeStops = new Map();
  // sessionId -> the newest text there still to reach the gateway: a text
  // waits for the one before it, so turns start in the order texts came in
  // even while one's files are downloading.
  const handing = new Map();
  // noticeKeyOf -> when a tapback or sticker was taken, to take a second report of it as the same one.
  const noticesSeen = new Map();
  // sessionId -> the person's texts this process took there, newest last,
  // for a tapback to go on, each with the turn of ours running there when
  // it came (`during`).
  const heard = new Map();
  // `${sessionId}|${guid}` -> a text taken but not yet handed to the
  // gateway: an edit or unsend that comes meanwhile changes it there
  // (`edited`, `unsent`) instead of being told as a note, and settles
  // when the text does (`decided`), so a text kept for the next start
  // keeps its edit too.
  const waiting = new Map();
  // sessionId -> a turn running on a conversation here that no text here
  // started (the runtime's own, like a background task's outcome), while it
  // runs: { agentId, handle, key, speaker, files, said }.
  const outcomes = new Map();
  // sessionId -> what the last such turn there texted ({ at, said: digest ->
  // how many times it went out, files: paths, failed: its failure (error)
  // went out, done }), so a text's own delivery that finds the turn finished
  // doesn't text it again (`answerMessage`).
  const reportedAhead = new Map();
  const stopController = new AbortController();
  const starting = new Set();
  let host;
  let unsubscribe;
  let store;

  const stopping = () => stopController.signal.aborted;

  /**
   * Sends `text` as one or more texts into a space (`where`: `{ spaceId,
   * sender }`, the agent user it goes out as). Text with nothing left once
   * its markdown is gone is refused rather than reported as sent. With
   * `wanted`, stops quietly before any attempt once it says no, and
   * returns false. With `bubbles`, the text goes out a text per paragraph
   * (`bubblesOf`), the way an answer does.
   *
   * Every piece carries an idempotency key that its retries reuse, so a
   * send Photon took but never confirmed arrives once. `key` makes it the
   * same across restarts too; without one it holds for this call. A key
   * Photon has seen with another request means the piece went out before
   * (`sentBefore`).
   *
   * Markdown is taken out (`formattedTextsOf`): Photon 2.0 sends iMessage
   * text plain, without iMessage's formatting or link previews.
   *
   * With `replyTo` (a message id), the first piece goes out as an inline
   * reply to that text. Photon refusing that is not worth losing the words
   * over: the piece goes again as an ordinary text, under a key of its own,
   * since a refused send went nowhere.
   */
  const sendPieces = async (agentId, client, where, text, { markdown = true, key, wanted, bubbles = false, replyTo } = {}) => {
    const pieces = bubbles || markdown
      ? formattedTextsOf(text, { bubbles })
      : splitMessages(text).map((piece) => ({ text: piece, formatting: [] }));
    if (pieces.length === 0) {
      throw new Error('there is nothing to send: the message is empty once formatted for iMessage');
    }
    const base = key ?? randomUUID();
    for (const [index, piece] of pieces.entries()) {
      let reply = index === 0 && typeof replyTo === 'string' ? replyTo : undefined;
      for (let attempt = 0; ;) {
        if (wanted && !wanted()) {
          return false;
        }
        try {
          await client.send({
            spaceId: where.spaceId,
            senderId: where.sender,
            content: { type: 'text', format: 'plain', text: piece.text },
            ...(reply === undefined ? {} : { parentMessageId: reply }),
            key: reply === undefined && index === 0 && typeof replyTo === 'string' ? `${base}:${index}:plain` : `${base}:${index}`,
          });
          break;
        } catch (error) {
          if (sentBefore(error)) {
            break;
          }
          if (reply !== undefined && refused(error) && !stopping()) {
            warn(`photon: ${agentId} could not send its answer as a reply to the text it answers, so it goes as an ordinary text: ${error.message}`);
            reply = undefined;
            continue;
          }
          if (refused(error) || attempt >= sendRetryMs.length || stopping()) {
            throw error;
          }
          warn(`photon: ${agentId} could not send, retrying: ${error.message}`);
          await sleepFor(sendRetryMs[attempt], stopController.signal);
          attempt += 1;
        }
      }
    }
    return true;
  };

  /**
   * Sends one file: uploaded to Photon, then sent into the space under an
   * idempotency key from `key`, so a retry, or the same send after a
   * restart, arrives once. Photon failing either step is retried, then
   * thrown, so the caller can say the file didn't go out.
   */
  const sendAttachment = async (agentId, client, where, file, key) => {
    const retrying = async (call) => {
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await call();
        } catch (error) {
          if (refused(error) || attempt >= sendRetryMs.length || stopping()) {
            throw error;
          }
          warn(`photon: ${agentId} could not send ${file.name}, retrying: ${error.message}`);
          await sleepFor(sendRetryMs[attempt], stopController.signal);
        }
      }
    };
    const uploaded = await retrying(() => client.upload({ name: file.name, type: file.type, data: file.data, key: `${key}:upload` }));
    const id = uploaded?.id;
    if (typeof id !== 'string' || id.length === 0) {
      throw new Error('Photon took the upload but named no attachment');
    }
    try {
      await retrying(() => client.send({ spaceId: where.spaceId, senderId: where.sender, content: { type: 'attachment', attachmentId: id }, key }));
    } catch (error) {
      if (!sentBefore(error)) {
        throw error;
      }
    }
  };

  /**
   * Reads who texts the agent on which shared-line number into
   * `lineEntry.assigned` (`byHandle`: person -> pool number; `at`, when a
   * read last worked; `tried`, when one was last made), one read at a time. A key that may not list assignments
   * (it needs platforms:read) is told once and never asked again; any other
   * failure is warned of once until a read works. Never rejects.
   */
  const readLines = (agentId, lineEntry) => {
    if (typeof lineEntry.client.assignments !== 'function') {
      return Promise.resolve();
    }
    lineEntry.assigned ??= { byHandle: new Map(), at: undefined, tried: undefined, refused: false, warned: false, reading: undefined };
    const known = lineEntry.assigned;
    if (known.refused) {
      return Promise.resolve();
    }
    known.reading ??= Promise.resolve().then(async () => {
      const byHandle = new Map();
      for (const row of await lineEntry.client.assignments()) {
        const person = normalizeHandle(row?.handle);
        const line = normalizeHandle(row?.line);
        if (row?.released !== true && person !== null && line !== null && !line.includes('@')) {
          byHandle.set(person, line);
        }
      }
      known.byHandle = byHandle;
      known.at = now();
      known.warned = false;
    }).catch((error) => {
      if (error instanceof PhotonRefused) {
        known.refused = true;
        warn(`photon: ${agentId} can't tell people which number they text it on: its Photon key may not list the line's assignments (it needs platforms:read).`);
      } else if (!known.warned) {
        known.warned = true;
        warn(`photon: ${agentId} could not list its line's assignments, so it can't tell people which number they text it on: ${error.message}`);
      }
    }).finally(() => {
      known.tried = now();
      known.reading = undefined;
    });
    return known.reading;
  };

  /**
   * The shared-line number `handle` texts the agent on, as last read, or
   * undefined: no assignment (a dedicated line has none), or a key that may
   * not list them. Never waits: when the last good read is an hour old, or
   * the list lacks them, it is read again in the background, for the next
   * text, at most once a minute, so a failed read is tried again soon
   * rather than leaving an old list trusted.
   */
  const lineNumberFor = (agentId, lineEntry, handle) => {
    if (!lineEntry || handle === null) {
      return undefined;
    }
    const known = lineEntry.assigned;
    const age = known?.at === undefined ? Infinity : now() - known.at;
    const sinceTried = known?.tried === undefined ? Infinity : now() - known.tried;
    if (sinceTried >= LINES_RETRY_MS && (age >= LINES_KEPT_MS || known?.byHandle.has(handle) !== true)) {
      void readLines(agentId, lineEntry);
    }
    return lineEntry.assigned?.byHandle.get(handle);
  };

  /**
   * Where to text `handle`: the space they last texted the agent in, or
   * else a direct space Photon opens with them and the project's agent
   * user, the one its line texts as: the one texts to the agent came to,
   * or else the one Photon lists.
   */
  const chatFor = async (entry, handle) => {
    const known = entry.chats.get(handle);
    if (known && entry.lines.has(known.line)) {
      return { client: entry.lines.get(known.line).client, where: { spaceId: known.chatGuid, sender: known.sender } };
    }
    const first = entry.lines.values().next().value;
    if (!first) {
      throw new Error('it has no Photon project connected');
    }
    entry.agentUser ??= entry.chats.senderOn(first.line.key) ?? await first.client.agentUser();
    const sender = entry.agentUser;
    if (typeof sender !== 'string') {
      throw new Error('its Photon project has no iMessage line yet');
    }
    const user = await first.client.userFor(handle);
    const space = await first.client.spaceWith([sender, user?.id]);
    if (typeof space?.id !== 'string') {
      throw new Error('Photon opened no conversation for that handle');
    }
    entry.chats.set(handle, { line: first.line.key, chatGuid: space.id, sender });
    return { client: first.client, where: { spaceId: space.id, sender } };
  };

  const deliverTo = async (agentId, handle, text, options) => {
    const entry = running.get(agentId);
    if (!entry) {
      throw new Error(`${agentId} is not on iMessage here`);
    }
    const { client, where } = await chatFor(entry, handle);
    return sendPieces(agentId, client, where, text, options);
  };

  /** Sends without failing the caller: for notes whose loss costs nothing but the note. */
  const tell = async (agentId, handle, text) => {
    try {
      await deliverTo(agentId, handle, text, { markdown: false });
    } catch (error) {
      warn(`photon: ${agentId} could not send a note to ${maskHandle(handle)}: ${error.message}`);
    }
  };

  const nameOf = (agentId) => host?.agents?.().find((agent) => agent.id === agentId)?.name ?? agentId;

  /**
   * A gated call from a conversation on this channel: put it to the
   * agent's approvers by text. The person in the conversation is asked
   * when they are an approver; otherwise every approver is. A request from
   * another surface is that surface's to ask, so this neither sends nor
   * denies it.
   */
  const askApproval = async (event) => {
    const origin = event.delegatedFrom;
    const viaOrigin = origin?.metadata?.channel === CHANNEL && running.has(origin.agentId) ? origin : undefined;
    const metadata = (viaOrigin ? origin.metadata : event.metadata) ?? {};
    const scheduled = event.scheduleDestination?.channel?.trim().toLowerCase() === CHANNEL ? event.scheduleDestination : undefined;
    const here = metadata.channel === CHANNEL && typeof metadata.photonTo === 'string' ? metadata.photonTo : undefined;
    if (here === undefined && scheduled?.to === undefined) {
      return;
    }
    const askingAgent = viaOrigin?.agentId ?? event.agentId;
    const decline = (why) => {
      warn(`photon: ${why}; denying ${event.call?.toolName} for ${event.agentId}`);
      host.resolveApproval({ requestId: event.requestId, answer: 'deny', reason: 'undeliverable' });
    };
    const entry = running.get(askingAgent);
    if (!entry) {
      decline(`${askingAgent} is not on iMessage here`);
      return;
    }
    // A schedule may name the person (`to: "Dylan"`) rather than give a handle.
    const person = handleFor(entry.agent, here ?? scheduled.to);
    const recipients = person !== null && entry.agent.approvers.has(person) ? [person] : [...entry.agent.approvers];
    let code;
    do {
      code = newCode(random);
    } while ([...asks.values()].some((ask) => ask.code === code));
    const agentName = viaOrigin && origin.agentId !== event.agentId ? `${nameOf(event.agentId)} (for ${nameOf(origin.agentId)})` : nameOf(event.agentId);
    const ask = {
      requestId: event.requestId,
      agentId: askingAgent,
      code,
      askedTo: recipients,
      wrong: 0,
      spent: false,
      oneShot: event.oneShot === true,
      toolName: event.call?.toolName ?? 'a tool',
      agentName,
    };
    asks.set(event.requestId, ask);
    // Answered, timed out or denied while prompts were still going out:
    // nobody else is asked, and a send waiting on a retry is dropped, so
    // no code arrives after the note saying how it ended.
    const pending = () => asks.get(event.requestId) === ask && !ask.spent;
    let delivered = 0;
    for (const to of recipients) {
      if (!pending()) {
        break;
      }
      try {
        const sent = await deliverTo(askingAgent, to, promptText({
          agentName,
          toolName: ask.toolName,
          risk: event.risk,
          input: event.call?.input,
          origin: event.origin,
          oneShot: ask.oneShot,
          always: event.always,
          code,
          ...(person !== null && person !== to ? { about: maskHandle(person) } : {}),
        }), { markdown: false, wanted: pending });
        if (sent) {
          delivered += 1;
        }
      } catch (error) {
        warn(`photon: ${askingAgent} could not send an approval request to ${maskHandle(to)}: ${error.message}`);
      }
    }
    if (delivered === 0 && pending()) {
      asks.delete(event.requestId);
      decline('no approver could be texted');
    }
  };

  const settleApproval = async (event) => {
    const ask = asks.get(event.requestId);
    if (!ask) {
      return;
    }
    asks.delete(event.requestId);
    const text = ask.guessed
      ? `${ask.agentName}: ${ask.toolName} was denied after ${WRONG_ANSWER_LIMIT} wrong answers to its code. Someone may be guessing.`
      : outcomeText(ask, event);
    for (const to of ask.askedTo) {
      await tell(ask.agentId, to, text);
    }
  };

  /**
   * A text that reads as an approval answer, while this agent has a request
   * pending: settled here, never dispatched. Returns undefined when it is
   * not one, decided synchronously, so a message that goes on to dispatch
   * keeps its place behind the messages before it; otherwise a promise for
   * the notes it sends.
   */
  const answerApproval = (agentId, agent, message) => {
    const parsed = parseAnswer(message.text);
    if (!parsed) {
      return undefined;
    }
    const pending = [...asks.values()].filter((ask) => ask.agentId === agentId && !ask.spent);
    if (pending.length === 0) {
      return undefined;
    }
    const from = normalizeHandle(message.from);
    const overIMessage = message.service === 'imessage';
    const approver = from !== null && agent.approvers.has(from);
    if (parsed.code === undefined) {
      if (approver && overIMessage && pending.some((ask) => ask.askedTo.includes(from))) {
        return tell(agentId, from, 'To answer the approval request, reply with its code too, like Y K7QM2X.');
      }
      return undefined;
    }
    const ask = pending.find((candidate) => candidate.code === parsed.code);
    if (ask && approver && overIMessage) {
      ask.spent = true;
      if (!host.resolveApproval({ requestId: ask.requestId, answer: parsed.answer, actor: from })) {
        asks.delete(ask.requestId);
        return tell(agentId, from, 'That request is no longer pending.');
      }
      return Promise.resolve();
    }
    // A wrong code, a code over SMS, or a code from someone who is not an
    // approver: all count as guesses against every request pending.
    log(`photon: ${agentId} counted a wrong approval answer from ${maskHandle(from ?? message.from)} over ${message.service}.`);
    for (const candidate of pending) {
      candidate.wrong += 1;
      if (candidate.wrong >= WRONG_ANSWER_LIMIT) {
        candidate.spent = true;
        candidate.guessed = true;
        warn(`photon: ${agentId} denied ${candidate.toolName} after ${WRONG_ANSWER_LIMIT} wrong answers to its approval code.`);
        host.resolveApproval({ requestId: candidate.requestId, answer: 'deny', reason: 'undeliverable' });
      }
    }
    return approver && overIMessage ? tell(agentId, from, "That code doesn't match a pending request.") : Promise.resolve();
  };

  /**
   * "stop" from an approver over iMessage, while a turn runs in their
   * conversation: ends it, including a turn the host recovered after a
   * restart that no adapter started. With nothing running it is an
   * ordinary message. Only an approver, since a stop throws away work, and
   * only in a direct chat: their session is the direct one, so a "stop" said
   * in a group must not end it.
   */
  const stopRequest = (agentId, agent, message) => {
    if (!/^\s*stop[\s.!]*$/i.test(message.text) || message.service !== 'imessage' || message.group) {
      return false;
    }
    const from = normalizeHandle(message.from);
    if (from === null || !agent.approvers.has(from)) {
      return false;
    }
    const sessionId = sessionIdFor(agentId, from);
    const reason = `Stopped from iMessage by ${maskHandle(from)}`;
    const mine = turns.get(sessionId) ?? new Set();
    // One reason for every turn this stop ends, so the person is told once.
    const stop = new Error(reason);
    for (const controller of mine) {
      controller.abort(stop);
    }
    // Set before the call: a turn it aborts may fail before it returns.
    runtimeStops.set(sessionId, stop);
    const onSession = host.abortTurns?.(sessionId, reason) ?? 0;
    if (onSession === 0 && runtimeStops.get(sessionId) === stop) {
      runtimeStops.delete(sessionId);
    }
    if (mine.size === 0 && onSession === 0) {
      return false;
    }
    log(`photon: ${maskHandle(from)} stopped ${agentId}.`);
    return true;
  };

  /**
   * Says what one turn says, as it says it: the words the agent writes
   * before a tool call go out when the tool starts, and the rest when the
   * turn ends (`finish`). Each thing said goes out a text per paragraph,
   * under ids made from the turn's key, the words and how many times the
   * turn said them before, so the same words get the same ids whether
   * they went out while the turn ran or are sent from the session after a
   * restart, and Photon keeps one copy.
   *
   * A provider that runs its own tool loop sends no response between its
   * words and its tool call, so the words streamed since the last response
   * or call are what it said before the tool. Core's loop sends the
   * response first, and its text parts are what the session records.
   *
   * The first text the turn sends may go out as an inline reply:
   * `threadTo(carried, during)` names the text to attach it to, or
   * undefined. Before the turn's first tool step, the only newer texts it
   * can hold are ones that queued before it started, merged into it, so
   * only the texts that came while it ran count (`during`, its turnId).
   * After a tool step a newer text may have been steered in, and only the
   * session can say, so words said then go out unattached. The answer at
   * the end is told what the turn carried.
   */
  const createSpeaker = ({ agentId, turnId, key, send, typingOn, threadTo = () => undefined }) => {
    const sent = new Set();
    const said = new Map();
    const idOf = (text, times) => `${key}:said:${digestOf(text)}:${times}`;
    let words = '';
    let running = true;
    let chain = Promise.resolve();
    // A tool step has run: a newer text may be part of the turn now.
    let stepped = false;
    // A text of this turn has gone out: later ones are never attached.
    let opened = false;

    const sayOne = async (text, times, replyTo) => {
      const id = idOf(text, times);
      if (sent.has(id) || bubblesOf(text).length === 0) {
        return false;
      }
      sent.add(id);
      try {
        await send(text, id, opened ? undefined : replyTo);
      } catch (error) {
        // Sent again with the answer, under the same ids.
        sent.delete(id);
        throw error;
      }
      opened = true;
      return true;
    };

    const sayNow = (text) => {
      if (text.trim().length === 0) {
        return;
      }
      const times = said.get(text) ?? 0;
      said.set(text, times + 1);
      const replyTo = stepped ? undefined : threadTo([], turnId);
      chain = chain.then(async () => {
        try {
          if (await sayOne(text, times, replyTo) && running) {
            typingOn();
          }
        } catch (error) {
          warn(`photon: ${agentId} could not send what it said before a tool call; it goes again with the answer: ${error.message}`);
        }
      });
    };

    return {
      turnId,
      onEvent(event) {
        if (!running) {
          return;
        }
        if (event.type === 'provider.delta') {
          if (event.delta?.type === 'text') {
            words += event.delta.text;
          } else if (event.delta?.type === 'reset') {
            words = '';
          }
          return;
        }
        if (event.type === 'provider.response') {
          words = '';
          const parts = event.parts ?? [];
          if (parts.some((part) => part.type === 'tool-call')) {
            for (const part of parts) {
              if (part.type === 'text') {
                sayNow(part.text);
              }
            }
          }
          return;
        }
        if (event.type === 'tool.called') {
          sayNow(words);
          words = '';
          stepped = true;
        }
      },
      /** The turn is over: nothing more is said while it runs, and what was going out has gone. */
      async drain() {
        running = false;
        await chain;
      },
      /**
       * Sends what the turn said, in order, that hasn't gone out yet.
       * `carried` is the keys of the texts the turn took in (`carriedIn`).
       * Throws when a text can't be sent; the ones before it are out.
       */
      async finish(texts, carried = []) {
        await this.drain();
        const replyTo = threadTo(carried);
        const times = new Map();
        for (const text of texts) {
          const before = times.get(text) ?? 0;
          times.set(text, before + 1);
          await sayOne(text, before, replyTo);
        }
      },
    };
  };

  /** The speaker of the turn running on a session now, if this adapter started it. */
  const speakerFor = (sessionId) => {
    const queue = speaking.get(sessionId);
    if (!queue || queue.length === 0) {
      return undefined;
    }
    if (host?.activeTurnId) {
      const active = host.activeTurnId(sessionId);
      return active === undefined ? undefined : queue.find((speaker) => speaker.turnId === active);
    }
    return queue[0];
  };

  /**
   * Sends the files a turn's tools made (a tool result's `file` /
   * `files`) in the chat the turn answers. Each is read as itself and
   * only if unchanged since its result was recorded (lib/files.js). Returns
   * what didn't go out, `name: why`, for the person to be told.
   */
  const sendTurnFiles = (agentId, entry, lineEntry, where, to, session, idempotencyKey, skip) => sendFiles(
    agentId,
    entry,
    lineEntry,
    where,
    to,
    turnFiles(session, idempotencyKey)
      .filter((file) => !skip?.has(file.path))
      .map((file) => ({ ...file, producedAt: Date.parse(file.producedAt) })),
  );

  /**
   * Sends `files` (`{ path, producedAt: epoch ms, key }`) in order, as
   * `sendTurnFiles` says. `onSent(file)` hears each that went out.
   */
  const sendFiles = async (agentId, entry, lineEntry, where, to, files, onSent = () => {}) => {
    const trouble = [];
    for (const file of files) {
      const name = path.basename(file.path);
      try {
        const read = await readOwnFile(file.path, { producedAt: file.producedAt });
        const target = lineEntry ? { client: lineEntry.client, where } : await chatFor(entry, to);
        await sendAttachment(agentId, target.client, target.where, read, file.key);
        onSent(file);
      } catch (error) {
        warn(`photon: ${agentId} could not send ${name}: ${error.message}`);
        trouble.push(`${name}: ${error.message}`);
      }
    }
    return trouble;
  };

  /**
   * The agent and person of a direct conversation's session here
   * (`sessionIdFor`), or undefined for anything else: another channel's,
   * an agent not on iMessage here, or a session under one, like a
   * background task's worker or a sub-agent's (`photon:agent:person:…`).
   */
  const conversationOf = (sessionId) => {
    const [channel, agentId, handle] = sessionId.split(':');
    if (channel !== CHANNEL || !running.has(agentId)) {
      return undefined;
    }
    const person = normalizeHandle(handle);
    return person !== null && sessionIdFor(agentId, person) === sessionId ? { agentId, handle: person } : undefined;
  };

  const startOutcome = ({ agentId, handle }) => {
    const said = new Map();
    // Unique to this turn: the runtime reports a turn's end once, so its
    // texts go out once; a text's own delivery of the same turn is kept
    // from repeating them by `reportedAhead`.
    const key = idempotencyKeyFor(agentId, `turn-${randomUUID()}`);
    const speaker = createSpeaker({
      agentId,
      key,
      send: async (text, id) => {
        await deliverTo(agentId, handle, text, { key: id, bubbles: true });
        const digest = digestOf(text);
        said.set(digest, (said.get(digest) ?? 0) + 1);
      },
      typingOn: () => {},
    });
    return { agentId, handle, key, speaker, files: [], texts: [], said };
  };

  /**
   * The end of a turn no text here started, on a conversation here: the
   * files its tools made, then what it said that hasn't gone out yet. That
   * is every text its responses carried, in order (`saidIn` reads the same
   * from a session), so words said again after a tool go out again, and
   * the words before a tool aren't repeated. A provider that reports no
   * responses is answered with the reply channel-slack posts for a turn it
   * didn't start (`sessionRouting`). A turn that ends in silence says
   * nothing more.
   */
  const finishOutcome = (sessionId, outcome) => {
    const report = { at: now(), said: outcome.said, files: new Set() };
    report.done = (async () => {
      let reply;
      try {
        const routing = await host.sessionRouting?.(sessionId);
        reply = routing?.reply;
      } catch (error) {
        warn(`photon: ${outcome.agentId} could not read the answer of a turn it didn't start: ${error.message}`);
      }
      await outcome.speaker.drain();
      const entry = running.get(outcome.agentId);
      if (!entry) {
        return;
      }
      const trouble = await sendOutcomeFiles(entry, outcome, report);
      const texts = outcome.texts.length > 0 ? outcome.texts : reply !== undefined && reply.trim().length > 0 ? [reply] : [];
      if (texts.length > 0) {
        try {
          await outcome.speaker.finish(texts);
        } catch (error) {
          warn(`photon: ${outcome.agentId} could not send the answer of a turn it didn't start: ${error.message}`);
        }
      }
      await tellOutcomeUnsent(outcome, trouble);
    })().catch((error) => warn(`photon: ${outcome.agentId} could not send a turn it didn't start: ${error.message}`));
    keepReport(sessionId, report);
  };

  /**
   * The end of a turn no text here started that failed, on a conversation
   * here: what it said as it went has gone out; then its files and one
   * short note why, the way a text's own failed turn is answered. A stop
   * an approver texted there (`stopRequest`) is told as "Stopped.", once
   * for every turn that stop ended, and its files stay put, as for a
   * text's stopped turn. Kept in `reportedAhead`, marked `failed` once the
   * note went out, so a text's own delivery that finds this turn failed
   * (the start-up sweep failing the turn the last daemon was running)
   * doesn't tell it again, and does when the note couldn't be sent.
   */
  const failOutcome = (sessionId, outcome, event) => {
    const stop = runtimeStops.get(sessionId);
    const stopped = stop !== undefined && event.error === stop.message;
    if (stopped) {
      runtimeStops.delete(sessionId);
    }
    const report = { at: now(), said: outcome.said, files: new Set(), failed: false, error: event.error };
    report.done = (async () => {
      await outcome.speaker.drain();
      const entry = running.get(outcome.agentId);
      if (!entry) {
        return;
      }
      if (stopped) {
        if (toldStopped.has(stop)) {
          // A text's turn the same stop ended said it.
          report.failed = true;
          return;
        }
        toldStopped.add(stop);
        try {
          await deliverTo(outcome.agentId, outcome.handle, 'Stopped.', { markdown: false });
          report.failed = true;
        } catch (error) {
          warn(`photon: ${outcome.agentId} could not send a note to ${maskHandle(outcome.handle)}: ${error.message}`);
        }
        return;
      }
      const trouble = await sendOutcomeFiles(entry, outcome, report);
      // A refusal is a sentence for the person; anything else is a malfunction.
      const note = event.refused === true ? event.error : `Something went wrong: ${event.error}`;
      try {
        await deliverTo(outcome.agentId, outcome.handle, note, { markdown: false, key: `${outcome.key}:failed` });
        report.failed = true;
      } catch (error) {
        warn(`photon: ${outcome.agentId} could not say a turn it didn't start failed: ${error.message}`);
      }
      await tellOutcomeUnsent(outcome, trouble);
    })().catch((error) => warn(`photon: ${outcome.agentId} could not send a failed turn it didn't start: ${error.message}`));
    keepReport(sessionId, report);
  };

  /** The files a runtime turn's tools made, each path once at its last mention, as `turnFiles` keeps them. */
  const sendOutcomeFiles = (entry, outcome, report) => {
    const files = outcome.files
      .filter((file, index) => !outcome.files.slice(index + 1).some((later) => later.path === file.path))
      .map((file, index) => ({ ...file, key: `${outcome.key}:file:${index}` }));
    return sendFiles(outcome.agentId, entry, undefined, undefined, outcome.handle, files, (file) => report.files.add(file.path));
  };

  const tellOutcomeUnsent = async (outcome, trouble) => {
    if (trouble.length === 0) {
      return;
    }
    try {
      await deliverTo(outcome.agentId, outcome.handle, `I couldn't send ${trouble.join('; ')}.`, { markdown: false, key: `${outcome.key}:files` });
    } catch (error) {
      warn(`photon: ${outcome.agentId} could not say which files didn't go out: ${error.message}`);
    }
  };

  const keepReport = (sessionId, report) => {
    for (const [other, earlier] of reportedAhead) {
      if (now() - earlier.at > AHEAD_KEPT_MS) {
        reportedAhead.delete(other);
      }
    }
    reportedAhead.set(sessionId, report);
  };

  /**
   * An event of a turn on this channel's session that no speaker here
   * renders. Only when the host names the turn running on a session
   * (`activeTurnId`) and names none: a turn the runtime started, not one
   * another surface named and shows. Without that, which turn an event
   * belongs to is a guess, and nothing is texted.
   */
  const onUnrendered = (event) => {
    const { sessionId, type } = event;
    if (typeof host?.activeTurnId !== 'function' || host.activeTurnId(sessionId) !== undefined) {
      return;
    }
    if (type === 'session.failed') {
      // With no event of the turn before it too: the start-up sweep fails
      // the turn the last daemon was running.
      const started = outcomes.get(sessionId);
      outcomes.delete(sessionId);
      const conversation = started === undefined ? conversationOf(sessionId) : undefined;
      if (started !== undefined || conversation !== undefined) {
        failOutcome(sessionId, started ?? startOutcome(conversation), event);
      }
      return;
    }
    const turnEvent = type === 'provider.delta' || type === 'provider.response' || type === 'tool.called' || type === 'tool.completed';
    if (!turnEvent && type !== 'session.completed') {
      return;
    }
    let outcome = outcomes.get(sessionId);
    if (!outcome) {
      const conversation = conversationOf(sessionId);
      if (!conversation) {
        return;
      }
      outcome = startOutcome(conversation);
      outcomes.set(sessionId, outcome);
    }
    if (type === 'session.completed') {
      outcomes.delete(sessionId);
      finishOutcome(sessionId, outcome);
      return;
    }
    if (type === 'tool.completed' && event.result) {
      for (const filePath of filePathsOf(event.result)) {
        outcome.files.push({ path: filePath, producedAt: now() });
      }
    }
    if (type === 'provider.response') {
      // Each text of a response, as core's loop records it.
      for (const part of event.parts ?? []) {
        if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim().length > 0) {
          outcome.texts.push(part.text);
        }
      }
    }
    outcome.speaker.onEvent(event);
  };

  const typing = (client, where, on) => {
    Promise.resolve()
      .then(() => client.send({ spaceId: where.spaceId, senderId: where.sender, content: { type: 'typing', active: on }, key: randomUUID() }))
      .catch((error) => log(`photon: could not ${on ? 'show' : 'clear'} the typing indicator: ${error.message}`));
  };

  /**
   * Shows the sender their text was picked up: Photon marks the space read
   * as the agent, and the sender sees "Read". Called only for
   * a text the plugin acts on, so a refused one stays unread. Not awaited,
   * like the typing indicator: a slow or failed call never holds up the
   * turn or its place in line.
   */
  const markRead = (client, where) => {
    if (typeof where.spaceId !== 'string') {
      return;
    }
    Promise.resolve()
      .then(() => client.markRead({ spaceId: where.spaceId, actorId: where.sender }))
      .catch((error) => log(`photon: could not mark the chat read: ${error.message}`));
  };

  /**
   * A finished turn's answer: everything it said that hasn't gone out yet
   * (`saidIn`), sent in order. Nothing said, or only formatting, sends
   * nothing. A text that can't be sent keeps the message: the next start
   * reads it again, the gateway hands back the finished turn, and what
   * went out is sent again under the same ids, so Photon keeps one copy.
   */
  const sayAnswer = async (agentId, speaker, texts, carried) => {
    if (texts.length === 0) {
      return 'settled';
    }
    if (texts.every((text) => bubblesOf(text).length === 0)) {
      // Only formatting, like a lone ---: nothing to text, so answered by
      // saying nothing, as an empty reply is.
      log(`photon: ${agentId}'s answer was empty once formatted for iMessage; nothing sent.`);
      return 'settled';
    }
    try {
      await speaker.finish(texts, carried);
    } catch (error) {
      warn(`photon: ${agentId} could not send its answer; it will be sent after the next start: ${error.message}`);
      return 'kept';
    }
    return 'settled';
  };

  /**
   * A text's place in its conversation's line to the gateway: `before`
   * settles once the text ahead of it has been handed over (undefined when
   * none is waiting), and `handed()` lets the next one go.
   */
  const inOrder = (sessionId) => {
    const before = handing.get(sessionId);
    let release;
    const handed = new Promise((resolve) => {
      release = resolve;
    });
    const tail = (before ?? Promise.resolve()).then(() => handed);
    handing.set(sessionId, tail);
    let done = false;
    return {
      before,
      handed: () => {
        if (done) {
          return;
        }
        done = true;
        release();
        if (handing.get(sessionId) === tail) {
          handing.delete(sessionId);
        }
      },
    };
  };

  /**
   * The text a tapback or sticker was on, or an inline reply answers:
   * `{ mine, text }`, or undefined when Photon can't say in time, so the
   * note goes without the quote. With `chatGuid` (a space id), a text from
   * any other space is undefined too: a reply names its text by id, and a
   * sender's client could name one from someone else's conversation.
   */
  const targetOf = async (agentId, client, guid, { chatGuid, what = 'a tapback was on' } = {}) => {
    let timer;
    try {
      const found = await Promise.race([
        Promise.resolve().then(() => client.message(guid)),
        new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer in ${LOOKUP_TIMEOUT_MS / 1000}s`)), LOOKUP_TIMEOUT_MS);
        }),
      ]);
      if (chatGuid !== undefined && found?.space?.id !== chatGuid) {
        throw new Error('it is not in this chat');
      }
      const text = wordsOf(found?.content);
      return { mine: found?.sentBy?.kind === 'agent', text: text.trim().length > 0 && typeof found?.deletedAt !== 'string' ? text : undefined };
    } catch (error) {
      log(`photon: ${agentId} could not look up the text ${what}: ${error?.message ?? String(error)}`);
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };

  // A text with no files and none ahead of it waiting reaches
  // gateway.dispatch synchronously, so texts reach the gateway in the order
  // intake hands them over; one with files, or behind one, waits its turn
  // (inOrder).
  const answer = (gateway, agentId, entry, message) => {
    const registration = {};
    const answered = answerMessage(gateway, agentId, entry, message, registration);
    // An edit applied to this text while it waited settles as the text does.
    answered.then((outcome) => registration.decide?.(outcome === 'kept' ? 'kept' : 'settled'), () => registration.decide?.('settled'));
    return answered;
  };

  const answerMessage = async (gateway, agentId, entry, message, registration) => {
    const { agent } = entry;
    const lineEntry = entry.lines.get(message.line);
    // The space the text came in, and the agent user it came to, which
    // answers it.
    const where = { spaceId: message.chatGuid, sender: message.sender };
    const from = normalizeHandle(message.from);
    // A tapback or sticker on a text: nothing anyone typed, so never read
    // as an approval answer or a stop, whatever text it was on.
    // An edit or unsend is said to the agent too, never read as either:
    // only words typed now answer an approval or stop a turn.
    const { notice, change } = message;
    const isText = !notice && !change;
    const approval = isText ? answerApproval(agentId, agent, message) : undefined;
    if (approval) {
      // Taken as an answer only from an approver over iMessage; anyone
      // else's guess is counted, not read. Never a group: marking it read
      // would mark the refused texts of everyone else in it.
      if (lineEntry && from !== null && agent.approvers.has(from) && message.service === 'imessage' && !message.group) {
        markRead(lineEntry.client, where);
      }
      await approval;
      return 'settled';
    }
    if (isText && stopRequest(agentId, agent, message)) {
      if (lineEntry) {
        markRead(lineEntry.client, where);
      }
      return 'settled';
    }
    if (isText && from !== null && agent.approvers.has(from) && message.service === 'imessage' && !message.group && typeof message.chatGuid === 'string' && typeof message.sender === 'string' && lineEntry) {
      // Where approvals reach an approver, whether or not they may also
      // talk to the agent: a shared-pool line can't open the chat itself.
      entry.chats.set(from, { line: message.line, chatGuid: message.chatGuid, sender: message.sender });
    }
    const verdict = admit(message, agent);
    if (!verdict.admit) {
      log(`photon: ${agentId} refused ${notice ? 'a tapback' : change ? `an ${change.unsent ? 'unsend' : 'edit'}` : 'a message'} from ${maskHandle(message.from)}: ${verdict.reason}.`);
      return 'settled';
    }
    if (notice) {
      const seenAt = now();
      for (const [key, at] of noticesSeen) {
        if (seenAt - at > NOTICE_SEEN_MS) {
          noticesSeen.delete(key);
        }
      }
      const key = noticeKeyOf(agentId, verdict.from, message);
      if (noticesSeen.has(key)) {
        return 'settled';
      }
      noticesSeen.set(key, seenAt);
    }
    if (typeof message.chatGuid === 'string' && typeof message.sender === 'string' && lineEntry) {
      entry.chats.set(verdict.from, { line: message.line, chatGuid: message.chatGuid, sender: message.sender });
    }
    const sessionId = sessionIdFor(agentId, verdict.from);
    let was;
    if (change) {
      // The text as this process heard it, kept current: a later edit
      // quotes the newest words, and an unsent text is no longer one the
      // agent can react to or answer inline.
      const texts = heard.get(sessionId) ?? [];
      const at = texts.findIndex((text) => text.guid === change.target);
      if (at >= 0) {
        was = texts[at].text;
        if (change.unsent) {
          texts.splice(at, 1);
        } else {
          texts[at] = { ...texts[at], text: change.edited };
        }
      }
      const held = waiting.get(`${sessionId}|${change.target}`);
      if (held) {
        // Its turn hasn't started: the turn starts with the new words, or
        // not at all.
        if (change.unsent) {
          held.unsent = true;
        } else {
          held.edited = change.edited;
        }
        return held.decided;
      }
    }
    let wait;
    if (isText && typeof message.guid === 'string') {
      const texts = heard.get(sessionId) ?? [];
      texts.push({ guid: message.guid, chatGuid: message.chatGuid, text: message.text, during: speakerFor(sessionId)?.turnId });
      heard.set(sessionId, texts.slice(-HEARD_KEPT));
      const key = `${sessionId}|${message.guid}`;
      wait = { decided: new Promise((resolve) => { registration.decide = resolve; }) };
      // Handed over, dropped or kept: an edit from now on is a note.
      wait.started = () => {
        if (waiting.get(key) === wait) {
          waiting.delete(key);
        }
      };
      waiting.set(key, wait);
    }
    const idempotencyKey = idempotencyKeyFor(agentId, message.guid);
    const metadata = {
      channel: CHANNEL,
      photonTo: verdict.from,
      senderTrust: verdict.senderTrust,
      // A named person by name, so their number stays out of the prompt.
      conversation: { kind: 'direct', ...(verdict.principal ? { with: entry.agent.names.get(verdict.from) ?? verdict.from } : {}) },
    };
    let repeat;
    let absorbed = false;
    let session;
    let failure;
    const controller = new AbortController();
    // Whether typing shows for this turn, so it is turned off at the end:
    // from the start for a text, and for a tapback or an edit's note only
    // once the agent says something before a tool and keeps working.
    let typed = isText;
    const mine = turns.get(sessionId) ?? new Set();
    mine.add(controller);
    turns.set(sessionId, mine);
    /**
     * The text this turn's answer goes out attached to, as an inline reply:
     * this one, when the person has texted here since (while turn `during`
     * ran, when given) and the turn didn't take that newer text in
     * (`carried`). Never a tapback's turn, and only over iMessage: Photon
     * refuses a reply to an SMS text, and sends one to an RCS text
     * unattached.
     */
    const threadFor = (carried, during) => {
      if (!isText || !lineEntry || message.service !== 'imessage' || typeof message.guid !== 'string') {
        return undefined;
      }
      const texts = heard.get(sessionId) ?? [];
      const at = texts.findIndex((text) => text.guid === message.guid);
      const newer = at >= 0 && texts.slice(at + 1)
        .some((text) => (during === undefined || text.during === during) && text.chatGuid === message.chatGuid
          && !carried.includes(idempotencyKeyFor(agentId, text.guid)));
      return newer ? message.guid : undefined;
    };
    const speaker = createSpeaker({
      agentId,
      turnId: randomUUID(),
      key: idempotencyKey,
      threadTo: threadFor,
      send: (text, key, replyTo) => (lineEntry
        ? sendPieces(agentId, lineEntry.client, where, text, { key, bubbles: true, replyTo })
        : deliverTo(agentId, verdict.from, text, { key, bubbles: true })),
      typingOn: () => {
        if (lineEntry) {
          typed = true;
          typing(lineEntry.client, where, true);
        }
      },
    });
    const queue = speaking.get(sessionId) ?? [];
    queue.push(speaker);
    speaking.set(sessionId, queue);
    // A tapback may well need no answer: nothing to mark read, and no
    // typing shown for a reply that may not come.
    if (lineEntry && isText) {
      markRead(lineEntry.client, where);
      typing(lineEntry.client, where, true);
    }
    // The shared-line number they text the agent on. Only a text carries
    // it: a tapback or an edit is a note about one.
    const line = isText ? lineNumberFor(agentId, lineEntry, verdict.from) : undefined;
    const place = inOrder(sessionId);
    let held = false;
    let ignored = false;
    try {
      let files = NO_FILES;
      let userMessage;
      let replyLine;
      if (notice) {
        await place.before;
        const target = await targetOf(agentId, lineEntry?.client, notice.target);
        if (target?.mine === false) {
          // On their own text: not something said to the agent.
          ignored = true;
        } else {
          // The sticker as an image, said as the sticker on the text it is.
          files = await readAttachments(lineEntry?.client, message.attachments.map((attachment) => ({ ...attachment, kind: 'attachment' })), {
            convertImage: verdict.senderTrust === 'user' ? convertImage ?? undefined : undefined,
            convertRefused: verdict.senderTrust !== 'user' && typeof convertImage === 'function',
            signal: AbortSignal.any([stopController.signal, controller.signal]),
            warn,
          });
          userMessage = userMessageFor(noticeText(notice, target?.text, { hasImage: files.images.length > 0 }), files);
        }
      } else if (change) {
        await place.before;
        userMessage = changeText(change, was);
      } else if (place.before || message.attachments.length > 0 || message.replyTo !== undefined) {
        await place.before;
        if (message.replyTo !== undefined) {
          // An inline reply: the text it answers goes ahead of the words.
          const target = await targetOf(agentId, lineEntry?.client, message.replyTo, { chatGuid: message.chatGuid, what: 'a reply was to' });
          replyLine = replyNote(target);
        }
        // Read only once admitted: nothing is downloaded for a text the
        // agent won't answer. "stop" or the daemon stopping ends it. A
        // photo is decoded on this host (sips, heif-convert) only for a principal: under
        // `admit: anyone` a stranger's file stays bytes for the model. For
        // the same reason only a principal's files are saved to the workspace.
        files = await readAttachments(lineEntry?.client, message.attachments, {
          convertImage: verdict.senderTrust === 'user' ? convertImage ?? undefined : undefined,
          convertRefused: verdict.senderTrust !== 'user' && typeof convertImage === 'function',
          signal: AbortSignal.any([stopController.signal, controller.signal]),
          warn,
          ...(verdict.senderTrust === 'user' && saveFile ? { save: (file) => saveFile(agentId, file) } : {}),
        });
      }
      if (wait?.unsent) {
        // Unsent before its turn started: nothing to answer.
        log(`photon: ${agentId} is not answering a text ${maskHandle(verdict.from)} unsent before its turn started.`);
        ignored = true;
        const texts = heard.get(sessionId) ?? [];
        heard.set(sessionId, texts.filter((text) => text.guid !== message.guid));
      }
      // An edit that came while it waited: the turn starts with the new words.
      const words = wait?.edited ?? message.text;
      const withReply = replyLine === undefined ? words : words.length > 0 ? `${replyLine}\n${words}` : replyLine;
      const userText = line === undefined ? withReply : withReply.length > 0 ? `${lineNote(line)}\n${withReply}` : lineNote(line);
      wait?.started();
      if (ignored) {
        // Nothing to start.
      } else if (stopping() && !controller.signal.aborted) {
        // Stopped before its turn could start: read again, whole, at the next start.
        held = true;
      } else if (!controller.signal.aborted) {
        const dispatched = gateway.dispatch({
          sessionId,
          agentId,
          userMessage: userMessage ?? userMessageFor(userText, files),
          ...(files.images.length > 0 ? { images: files.images } : {}),
          // A tapback or an edit is said to the agent, and may need nothing back.
          ...(isText ? {} : { replyOptional: true }),
          metadata,
          turnId: speaker.turnId,
          signal: controller.signal,
          idempotencyKey,
          onRepeat: (kind) => {
            repeat = kind;
          },
          onAbsorbed: () => {
            absorbed = true;
          },
        });
        place.handed();
        session = await dispatched;
      }
    } catch (error) {
      failure = error;
    } finally {
      place.handed();
      wait?.started();
      mine.delete(controller);
      if (mine.size === 0 && turns.get(sessionId) === mine) {
        turns.delete(sessionId);
      }
      const left = (speaking.get(sessionId) ?? []).filter((other) => other !== speaker);
      if (left.length > 0) {
        speaking.set(sessionId, left);
      } else {
        speaking.delete(sessionId);
      }
      if (lineEntry && typed) {
        typing(lineEntry.client, where, false);
      }
    }
    if (held) {
      return 'kept';
    }
    if (ignored) {
      return 'settled';
    }
    // What it said before a tool call goes out ahead of anything said now.
    await speaker.drain();
    const replyTo = async (text) => {
      if (!lineEntry) {
        await deliverTo(agentId, verdict.from, text, { key: idempotencyKey });
        return;
      }
      await sendPieces(agentId, lineEntry.client, where, text, { key: idempotencyKey });
    };
    if (controller.signal.aborted) {
      const stop = controller.signal.reason;
      if (!toldStopped.has(stop)) {
        toldStopped.add(stop);
        await tell(agentId, verdict.from, 'Stopped.');
      }
      return 'settled';
    }
    if (repeat === 'live' || absorbed) {
      // Another delivery of this message, or the turn it was merged into,
      // posts the answer.
      return 'settled';
    }
    /** Says which of the turn's files didn't go out, keyed so a restart says it once. */
    const tellUnsent = async (trouble) => {
      if (trouble.length === 0) {
        return;
      }
      const note = `I couldn't send ${trouble.join('; ')}.`;
      const options = { markdown: false, key: `${idempotencyKey}:files` };
      try {
        if (lineEntry) {
          await sendPieces(agentId, lineEntry.client, where, note, options);
        } else {
          await deliverTo(agentId, verdict.from, note, options);
        }
      } catch (error) {
        warn(`photon: ${agentId} could not say which files didn't go out: ${error.message}`);
      }
    };
    let reply;
    let outcome = 'settled';
    let unsent = [];
    if (session) {
      // A turn the runtime finished with no one here rendering it (the
      // start-up sweep finishing one parked on an approval) was texted as
      // it ended; this delivery, queued behind it, found it finished.
      let ahead;
      if (repeat === 'finished') {
        const report = reportedAhead.get(sessionId);
        if (report && now() - report.at <= AHEAD_KEPT_MS) {
          await report.done;
          ahead = report;
        }
      }
      // The files the turn's tools made go out before the rest of the
      // answer, which usually speaks of them. What it said before a tool
      // call has already gone out.
      unsent = await sendTurnFiles(agentId, entry, lineEntry, where, verdict.from, session, idempotencyKey, ahead?.files);
      const failed = turnFailureFor(session, idempotencyKey);
      // The runtime's failure of this turn was told as it came (`failOutcome`):
      // the same failure, since the event names no turn and another turn's
      // told just before mustn't stand in for this one.
      if (failed !== undefined && ahead?.failed === true && ahead.error === failed) {
        await tellUnsent(unsent);
        return 'settled';
      }
      if (failed === undefined) {
        // Each time the runtime turn sent words covers one time the turn said them.
        const left = new Map(ahead?.said ?? []);
        const said = saidIn(session, idempotencyKey).filter((text) => {
          const digest = digestOf(text);
          const times = left.get(digest) ?? 0;
          left.set(digest, times - 1);
          return times <= 0;
        });
        const answered = await sayAnswer(agentId, speaker, said, carriedIn(session, idempotencyKey));
        if (answered === 'settled') {
          await tellUnsent(unsent);
        }
        return answered;
      }
      reply = `Something went wrong and I couldn't finish that: ${failed}`;
    } else if (failure?.name === 'GatewayStoppingError') {
      // Read again at the next start, and answered then.
      outcome = 'kept';
      reply = failure.restarting === true
        ? "I'm restarting. I'll answer this when I'm back."
        : "I'm shutting down. I'll answer this when I'm running again.";
    } else {
      // Told, not retried: the same refusal would come back each time.
      warn(`photon: ${agentId} could not start a turn: ${failure instanceof Error ? failure.message : String(failure)}`);
      reply = `I couldn't start on that: ${failure instanceof Error ? failure.message : String(failure)}`;
    }
    try {
      if (outcome === 'kept') {
        // A note, not the answer: no idempotency key, so the real answer
        // after the restart isn't taken for a repeat of it.
        if (lineEntry) {
          await sendPieces(agentId, lineEntry.client, where, reply, { markdown: false });
        } else {
          await deliverTo(agentId, verdict.from, reply, { markdown: false });
        }
      } else {
        await replyTo(reply);
      }
    } catch (error) {
      // The turn's outcome is in the session; the next start reads this
      // message again and the gateway hands back the finished turn.
      warn(`photon: ${agentId} could not send its answer; it will be sent after the next start: ${error.message}`);
      return 'kept';
    }
    await tellUnsent(unsent);
    return outcome;
  };

  /**
   * Where each person last texted the agent, and as which agent user it
   * answers there, kept in the agent's record so a restart doesn't lose
   * it: without it `message.send` and approval texts would have no line
   * to go out on until someone texted again. Written only when a route
   * changes.
   */
  const routesFor = (agentId, record) => {
    const chats = new Map(Object.entries(record.chats ?? {}));
    return {
      get: (handle) => chats.get(handle),
      /**
       * The agent user of a route on `lineKey`: who the agent texts as when it
       * starts a conversation there. A route kept from an earlier project names
       * a user of that project, so it doesn't count.
       */
      senderOn: (lineKey) => [...chats.values()].find((route) => route.line === lineKey && typeof route.sender === 'string')?.sender,
      set: (handle, route) => {
        const known = chats.get(handle);
        if (known?.line === route.line && known?.chatGuid === route.chatGuid && known?.sender === route.sender) {
          return;
        }
        chats.set(handle, route);
        record.chats = Object.fromEntries(chats);
        try {
          store.save(agentId, record);
        } catch (error) {
          warn(`photon: ${agentId} could not save where to text ${maskHandle(handle)}; it is kept until the next restart: ${error.message}`);
        }
      },
    };
  };

  const positionFor = (agentId, record, lineKey) => ({
    get: () => record.lines[lineKey],
    set: (value) => {
      record.lines[lineKey] = value;
      store.save(agentId, record);
    },
  });

  /**
   * Brings one agent onto its Photon 2.0 project: checks the key against
   * the project, then reads its events. Photon being unreachable at start
   * is retried with backoff. A refused key, or a Photon 1.0 project id, is
   * said once and the agent stays off iMessage until it is fixed with
   * `stratus channel set` and the daemon restarts.
   */
  const startAgent = async (gateway, agentId, agent) => {
    let record;
    try {
      record = store.load(agentId) ?? { lines: {} };
    } catch (error) {
      warn(`photon: ${agentId} is not on iMessage: ${error.message}. Remove ${store.file(agentId)} to start reading from now on; texts sent since it was last written won't be answered.`);
      return;
    }
    const { projectId, apiKey } = secrets[agentId] ?? {};
    if (typeof projectId !== 'string' || !projectId.startsWith('pho_prj_') || typeof apiKey !== 'string' || apiKey.length === 0) {
      warn(`photon: ${agentId} is not on iMessage: ${STORE_2_0.replace('<id>', agentId)}`);
      return;
    }
    let client;
    try {
      client = await connect({ projectId, apiKey, ...(fetch ? { fetch } : {}) });
    } catch (error) {
      warn(`photon: ${agentId} is not on iMessage: ${error.message}`);
      return;
    }
    for (let attempt = 0; !stopping(); attempt += 1) {
      try {
        await client.check();
        break;
      } catch (error) {
        if (error instanceof PhotonRefused) {
          warn(`photon: ${agentId} is not on iMessage: ${error.message}. Store a key for this project with \`stratus channel set photon --agent ${agentId} projectId apiKey\`, then restart the daemon.`);
          return;
        }
        const delay = startRetryMs[Math.min(attempt, startRetryMs.length - 1)];
        (attempt === 0 ? warn : log)(`photon: ${agentId} could not reach its Photon project: ${error.message} Trying again in ${Math.round(delay / 1000)}s.`);
        await sleepFor(delay, stopController.signal);
      }
    }
    if (stopping()) {
      return;
    }
    const line = { key: projectId };
    const lineEntry = { line, client };
    // Who texts the agent on which shared-line number, read before the
    // first text is; a slow read carries on and serves later texts.
    await waitAtMost(readLines(agentId, lineEntry), lineLookupMs, stopController.signal);
    if (stopping()) {
      return;
    }
    const entry = { agent, lines: new Map(), chats: routesFor(agentId, record) };
    running.set(agentId, entry);
    const intake = createLineIntake({
      client,
      line,
      label: agentId,
      position: positionFor(agentId, record, line.key),
      handle: (message) => answer(gateway, agentId, entry, message),
      log,
      warn,
      now,
      replayCapMs: agent.replayCapMs,
      ...(retryMs ? { retryMs } : {}),
    });
    lineEntry.intake = intake;
    entry.lines.set(line.key, lineEntry);
    void intake.start();
    log(`photon: ${agentId} is on iMessage through Photon.`);
  };

  return {
    name: CHANNEL,
    async start(gateway) {
      host = gateway;
      unsubscribe = gateway.bus.subscribe((event) => {
        if (event?.type === 'tool.approval-requested') {
          void askApproval(event).catch((error) => warn(`photon: could not ask for approval: ${error.message}`));
        } else if (event?.type === 'tool.approval-resolved') {
          void settleApproval(event).catch((error) => warn(`photon: could not report an approval: ${error.message}`));
        } else if (typeof event?.sessionId === 'string' && event.sessionId.startsWith(`${CHANNEL}:`)) {
          const speaker = speakerFor(event.sessionId);
          if (speaker) {
            // A turn of ours: anything a runtime turn there left unended is over.
            outcomes.delete(event.sessionId);
            speaker.onEvent(event);
          } else {
            onUnrendered(event);
          }
        }
      });
      store = createCursorStore({ directory: stateDirectory });
      // In the background: Photon being slow to answer must not hold the
      // daemon's start.
      for (const [agentId, agent] of config.agents) {
        const started = startAgent(gateway, agentId, agent)
          .catch((error) => warn(`photon: ${agentId} could not start: ${error.message}`))
          .finally(() => starting.delete(started));
        starting.add(started);
      }
    },
    async stop() {
      stopController.abort();
      await Promise.allSettled([...starting]);
      // Intake first, so nothing new starts; the bus last, so a request
      // the shutdown settles is still reported.
      const entries = [...running.values()];
      await Promise.allSettled(entries.flatMap((entry) => [...entry.lines.values()].map(({ intake }) => intake.stop())));
      unsubscribe?.();
      unsubscribe = undefined;
      await Promise.allSettled(entries.flatMap((entry) => [...entry.lines.values()].map(({ client }) => client.close?.())));
      running.clear();
    },
    async resolveOutbound({ agentId, to }) {
      const entry = running.get(agentId);
      if (!entry) {
        throw new Error(`${agentId} is not on iMessage here.`);
      }
      const { principals, approvers } = entry.agent;
      const handle = handleFor(entry.agent, to);
      if (handle === null) {
        throw new Error(notAHandle(agentId, entry.agent, to, (person) => principals.has(person) || approvers.has(person)));
      }
      if (!principals.has(handle) && !approvers.has(handle)) {
        throw new Error(`${agentId} only texts people listed as its principals or approvers in the photon plugin config, and ${maskHandle(handle)} isn't one.`);
      }
      return {
        post: async (text) => {
          await deliverTo(agentId, handle, text);
          return { channel: handle, ts: String(now()) };
        },
      };
    },
    /**
     * The conversation a session lives in (`ChannelAdapter.sessionConversation`):
     * the person of a direct conversation's session of this agent here, by
     * its id alone (`conversationOf`), else undefined. Core asks it to post
     * a background task's fallback notice where the task was asked for,
     * when the turn writing the result up fails or says nothing; that post
     * goes through `resolveOutbound`, so only principals and approvers get
     * it. This plugin reads no conversation for message.read and archives
     * none, the other uses core has for it.
     */
    sessionConversation(agentId, sessionId) {
      if (typeof sessionId !== 'string') {
        return undefined;
      }
      const conversation = conversationOf(sessionId);
      return conversation?.agentId === agentId ? conversation.handle : undefined;
    },
    /**
     * For imessage.send_file: whom a file goes to. `to` when it is one of
     * the agent's principals. With no one named, the person the
     * conversation is with, when it is on this channel and they are a
     * principal, or else the agent's only principal. Anyone else is
     * refused, approvers who aren't principals included.
     */
    fileRecipient({ agentId, to, metadata }) {
      const entry = running.get(agentId);
      if (!entry) {
        throw new Error(`${agentId} is not on iMessage here, so nothing was sent.`);
      }
      const { principals } = entry.agent;
      if (to === undefined || to === null || (typeof to === 'string' && to.trim().length === 0)) {
        const here = metadata?.channel === CHANNEL ? normalizeHandle(metadata.photonTo) : null;
        if (here !== null && principals.has(here)) {
          return here;
        }
        if (principals.size === 1) {
          return [...principals][0];
        }
        throw new Error(`Say who to send it to (to): ${agentId} has ${principals.size} principals on iMessage.`);
      }
      const handle = handleFor(entry.agent, to);
      if (handle === null) {
        throw new Error(notAHandle(agentId, entry.agent, to, (person) => principals.has(person)));
      }
      if (!principals.has(handle)) {
        throw new Error(`${agentId} only sends files to its principals in the photon plugin config, and ${entry.agent.names.get(handle) ?? maskHandle(handle)} isn't one.`);
      }
      return handle;
    },
    /**
     * For the prompt (`ChannelAdapter.outboundHint`): what `to` takes and
     * whom the agent can text first. Only named people are listed, by
     * name, so no one's number reaches the prompt; anyone it may text
     * but has no name in the config is reached by handle, which the
     * prompt doesn't list. Undefined for an agent not on iMessage here,
     * which `resolveOutbound` would refuse.
     */
    outboundHint(agentId) {
      const entry = running.get(agentId);
      if (!entry) {
        return undefined;
      }
      const { principals, approvers, names } = entry.agent;
      const people = new Set([...principals, ...approvers]);
      const named = [...people].filter((person) => names.has(person)).map((person) => ({ to: names.get(person) }));
      if (named.length === 0) {
        return { to: "an Apple ID email or a phone number like +15551234567, of someone in this agent's iMessage config" };
      }
      return {
        to: named.length === people.size
          ? 'one of the names listed next'
          : "one of the names listed next, or the Apple ID email or phone number (like +15551234567) of someone else in this agent's iMessage config",
        recipients: named,
      };
    },
    /** For imessage.send_file: `file` ({ name, data }) to `to`, in their direct chat, under `key`. */
    async sendFile({ agentId, to, file, key }) {
      const entry = running.get(agentId);
      if (!entry) {
        throw new Error(`${agentId} is not on iMessage here`);
      }
      const { client, where } = await chatFor(entry, to);
      await sendAttachment(agentId, client, where, file, key);
    },
    /**
     * For imessage.tapback: a text of the person
     * this iMessage conversation is with, in the chat they text from. The
     * newest, or with `words`, the newest that says them. Only from a
     * conversation on this channel: anywhere else there is no chat of
     * theirs the call is in.
     *
     * The texts the plugin took there since the daemon started come first:
     * the newest of them is the one the agent heard last. Photon's list of
     * the chat is asked only when none is left to choose from (after a
     * restart, or for words in an older text). It doesn't say in what order
     * it lists, so its texts are sorted by date here.
     */
    async theirText({ agentId, metadata, words }) {
      if (metadata?.channel !== CHANNEL || typeof metadata.photonTo !== 'string') {
        const where = typeof metadata?.channel === 'string' ? `, and this one is on ${metadata.channel}` : '';
        throw new Error(`Tapbacks and stickers work only in an iMessage conversation, on the texts of the person it is with${where}.`);
      }
      const entry = running.get(agentId);
      if (!entry) {
        throw new Error(`${agentId} is not on iMessage here, so nothing was put on.`);
      }
      const handle = normalizeHandle(metadata.photonTo);
      const route = handle === null ? undefined : entry.chats.get(handle);
      const lineEntry = route ? entry.lines.get(route.line) : undefined;
      if (!lineEntry) {
        throw new Error("They haven't texted you here yet, so there is no text of theirs to put it on.");
      }
      const wanted = typeof words === 'string' && words.trim().length > 0 ? words.replace(/\s+/g, ' ').trim().toLowerCase() : undefined;
      const says = (text) => wanted === undefined || (text ?? '').replace(/\s+/g, ' ').toLowerCase().includes(wanted);
      const known = (heard.get(sessionIdFor(agentId, handle)) ?? []).filter((text) => text.chatGuid === route.chatGuid);
      const recent = known.findLast((text) => says(text.text));
      const principal = entry.agent.principals.has(handle);
      const where = { spaceId: route.chatGuid, sender: route.sender };
      if (recent) {
        const text = (recent.text ?? '').trim();
        return { client: lineEntry.client, where, guid: recent.guid, text: text.length > 0 ? quoteOf(text) : '(a photo or file)', principal, handle };
      }
      const page = await lineEntry.client.recent({ spaceId: route.chatGuid, userId: route.sender });
      const theirs = (Array.isArray(page) ? page : [])
        .filter((message) => message?.sentBy?.kind === 'human' && message.space?.id === route.chatGuid && typeof message.deletedAt !== 'string')
        .filter((message) => wordsOf(message.content).trim().length > 0 || hasFile(message.content))
        .sort((a, b) => timeOf(b.createdAt) - timeOf(a.createdAt));
      if (theirs.length === 0) {
        throw new Error("They haven't texted you here yet, so there is no text of theirs to put it on.");
      }
      const chosen = theirs.find((message) => says(wordsOf(message.content)));
      if (!chosen) {
        throw new Error(`None of their recent texts here says "${quoteOf(words)}".`);
      }
      const text = wordsOf(chosen.content).trim();
      return { client: lineEntry.client, where, guid: chosen.id, text: text.length > 0 ? quoteOf(text) : '(a photo or file)', principal, handle };
    },
    /**
     * A tapback (`reaction` from `reactionFor`: a tapback by name, or one
     * emoji) on `target` (`theirText`), under `key`.
     */
    async setTapback(target, reaction, key) {
      const content = reaction.kind === 'emoji'
        ? { type: 'reaction', kind: 'emoji', reaction: reaction.emoji }
        : { type: 'reaction', kind: 'native', reaction: reaction.kind };
      try {
        await target.client.send({ spaceId: target.where.spaceId, senderId: target.where.sender, content, parentMessageId: target.guid, key });
      } catch (error) {
        if (!sentBefore(error)) {
          throw new Error(`The tapback didn't go on: ${error.message}`);
        }
      }
    },
    /** For doctor and tests: where each agent's lines stand. */
    status: () => Object.fromEntries([...running].map(([agentId, entry]) => [
      agentId,
      [...entry.lines.values()].map(({ intake }) => intake.status()),
    ])),
  };
};
