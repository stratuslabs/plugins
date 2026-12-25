/**
 * The pager channel: devices on the local network, each carrying a few
 * agents, talking by push-to-talk. PROTOCOL.md is the contract with the
 * firmware; this file is the plugin's side of it.
 *
 * - A voice turn: the device streams 16 kHz PCM between `listen.start` and
 *   `listen.stop`; the plugin transcribes it, dispatches it to the agent
 *   in the (device, agent) session, and answers with `reply` (screen text)
 *   and the reply spoken (`speak.*`). One turn per device at a time.
 * - Alerts: `message.send` and schedule reports to a pager address queue
 *   an alert on disk and send it if the device is connected; the device
 *   acknowledges each, and an unacknowledged one is sent again at the next
 *   `hello`. A turn's reply the device was not there to hear is kept the
 *   same way, as is the reply of a turn the daemon finished after a restart.
 * - Approvals: any call parked on a human for an agent a device carries is
 *   shown on that device when it is one of the agent's approvers, wherever
 *   the call came from, and settled with `resolveApproval` from the device.
 *   An approval settled anywhere else clears the prompt.
 *
 * Nothing here logs audio, tokens or transcripts: device ids, turn ids,
 * byte counts and timings only.
 */
import { randomBytes } from 'node:crypto';
import {
  admitsSender,
  channelSessionKey,
  CONVERSATION_METADATA_KEY,
  isPrincipal,
  leastTrusted,
  SENDER_TRUST_METADATA_KEY,
  senderTrustFor,
  turnFailureFor,
  turnReplyFor,
} from '@stratusagent/core';
import { approvalPrompt, outcomeFor } from './prompts.js';
import { createPagerServer } from './server.js';
import { clip, screenText, speakable, spokenWords, toAscii } from './text.js';
import { BYTES_PER_SECOND, createSpeakerShaper, SAMPLE_RATE } from '@stratusagent/speech';

export const CHANNEL = 'pager';
/** The session key's team segment: one namespace, since a device id is unique here. */
export const TEAM = 'local';
export const PROTOCOL = 1;
export const MAX_UTTERANCE_BYTES = 30 * BYTES_PER_SECOND; // 960 000
export const MAX_SPEECH_BYTES = 60 * BYTES_PER_SECOND; // 1 920 000
/** Speech is sent in pieces of this many bytes (half a second); the device buffers. */
export const SPEECH_CHUNK_BYTES = 16_000;
/** About a minute of speech: text past this is not sent to text-to-speech. */
export const SPEECH_TEXT_LIMIT = 1_200;
export const TURN_ID = /^[A-Za-z0-9_-]{8,32}$/;
/**
 * A recording with no `listen.stop` this long after its `listen.start` is
 * ended by the plugin: the 30 s cap plus room for a slow network. Without
 * it, a press whose stop never arrived held the device on busy until it
 * reconnected.
 */
export const LISTEN_TIMEOUT_MS = 35_000;
/**
 * The short status the device shows for each error code: its status strip
 * fits 8 characters.
 */
export const STATUS_TEXT = Object.freeze({
  nothing_heard: 'Silent',
  agent_not_allowed: 'Denied',
  stt_failed: 'STT fail',
  tts_failed: 'TTS fail',
  turn_failed: 'Failed',
  busy: 'Busy',
});
export const STATUS_LIMIT = 8;

/** What the screen says when a long turn lets the device go. */
export const HAND_OFF_SCREEN = 'Still working on it. The answer will come as an alert.';
/** The most an `activity` frame says: the core's own limit for a tool's words. */
export const ACTIVITY_LIMIT = 40;
const TRANSCRIPT_LIMIT = 140;
const NAME_LIMIT = 32;
const MAX_AVATAR_SIZES = 4;

/**
 * Said ahead of every transcript, so the agent knows how its answer will
 * be heard. Core has no channel-supplied reply guidance; this is the same
 * place a channel already writes what the agent should know about a
 * message (Slack's attachment notes, Vapi's call note).
 */
export const PAGER_NOTE = '(Spoken into a handheld pager and transcribed, so expect transcription slips. '
  + 'Your reply is read aloud and shown on a tiny screen. '
  + 'Answer in one short sentence, under 15 words: the answer itself, with no preamble, no details and no follow-up offer. '
  + 'Give more, still in a few short sentences, only when they ask for details. '
  + 'No markdown, lists, links or code. If something needs them, send it to a text channel and say you did.)';

/** What a wake turn's `turnId` starts with, so it never collides with a push-to-talk one. */
export const WAKE_TURN_PREFIX = 'w';

/**
 * The clock as a greeting needs it, in `timeZone` (the host's when unset):
 * `{ time: '9:12', weekday: 'Saturday', part: 'morning' }`.
 */
export const wakeMoment = (date, timeZone) => {
  const parts = (options) => Object.fromEntries(new Intl.DateTimeFormat('en-US', { ...(timeZone ? { timeZone } : {}), ...options })
    .formatToParts(date).map((part) => [part.type, part.value]));
  const clock = parts({ hour: 'numeric', minute: '2-digit', hour12: true, weekday: 'long' });
  const hour = Number(parts({ hour: 'numeric', hourCycle: 'h23' }).hour);
  const part = hour >= 5 && hour < 12 ? 'morning' : hour >= 12 && hour < 17 ? 'afternoon' : hour >= 17 && hour < 21 ? 'evening' : 'night';
  return { time: `${clock.hour}:${clock.minute}`, weekday: clock.weekday, part };
};

/**
 * What a wake turn dispatches: no one said it, so it says so, and it gives
 * the local time so the agent picks the right greeting.
 */
export const wakeNote = ({ owner, moment }) => {
  const hello = { morning: 'Morning', afternoon: 'Afternoon', evening: 'Evening', night: 'Hey' }[moment.part];
  const when = moment.part === 'night' ? `${moment.weekday} night` : `${moment.weekday} ${moment.part}`;
  const who = owner ?? 'them';
  return `(Not something anyone said: the pager was just switched on. It's ${moment.time} on ${when}. `
    + `Greet ${who} in a few words, like '${hello}${owner ? ` ${owner}` : ''}' or '${hello}, what are we working on?'. `
    + 'One short spoken sentence, nothing else.)';
};

const errorText = (error) => (error instanceof Error ? error.message : String(error));

/** Text cut to about a minute of speech, at a sentence end when there is one. */
const forSpeech = (text) => {
  if (text.length <= SPEECH_TEXT_LIMIT) return text;
  const head = text.slice(0, SPEECH_TEXT_LIMIT);
  const end = Math.max(head.lastIndexOf('. '), head.lastIndexOf('? '), head.lastIndexOf('! '));
  return end > SPEECH_TEXT_LIMIT / 2 ? head.slice(0, end + 1) : head;
};

export const createPagerAdapter = ({
  config,
  speech,
  avatars,
  store,
  log = () => {},
  warn = () => {},
  now = () => new Date(),
  newId = () => randomBytes(9).toString('base64url'),
  pingIntervalMs,
  drainTimeoutMs = 5_000,
  listenTimeoutMs = LISTEN_TIMEOUT_MS,
}) => {
  let gateway;
  let server;
  let unsubscribe;
  let stopping = false;
  let reloading = Promise.resolve();
  let boundPort;
  const devices = new Map(); // deviceId -> { config, conn, avatarSizes, listen, busy }
  for (const device of config.devices.values()) {
    devices.set(device.id, { config: device, conn: undefined, avatarSizes: [], listen: undefined, busy: undefined });
  }
  const approvals = new Map(); // requestId -> { devices: Set, frame, shownInFull }
  const rendering = new Map(); // sessionId -> turns this adapter is waiting on
  // sessionId -> the turn a device is thinking on there: its dispatch key,
  // what the device was last told it is doing, and the background tasks
  // that turn started.
  const thinking = new Map();
  const inFlight = new Set();

  const track = (promise) => {
    const tracked = Promise.resolve(promise).catch((error) => warn(`pager: ${errorText(error)}`));
    inFlight.add(tracked);
    void tracked.finally(() => inFlight.delete(tracked));
    return tracked;
  };

  /** Ends a device's open recording, its timer with it. */
  const dropListen = (runtime) => {
    clearTimeout(runtime.listen?.timer);
    runtime.listen = undefined;
  };

  const sessionFor = (agentId, deviceId) => channelSessionKey({ channel: CHANNEL, agentId, team: TEAM, conversation: deviceId });
  const onRoster = (agentId) => gateway?.agents().find((agent) => agent.id === agentId);
  const nameOf = (agentId) => onRoster(agentId)?.name ?? agentId;
  const carried = (runtime) => runtime.config.agents.filter((agentId) => onRoster(agentId) !== undefined);

  /**
   * The room: a direct conversation, with the device's owner named when the
   * device is a principal. The name is the operator's word from the trusted
   * config, the only kind core lets into `with`; without it the agent
   * knows it is talking to one person but not to whom, and holds back what
   * another conversation told it.
   */
  const metadataFor = (deviceId, senderTrust) => {
    const owner = devices.get(deviceId)?.config.owner;
    const named = owner !== undefined && isPrincipal(config.senderPolicy, deviceId);
    return {
      channel: CHANNEL,
      pagerDevice: deviceId,
      [SENDER_TRUST_METADATA_KEY]: senderTrust,
      [CONVERSATION_METADATA_KEY]: { kind: 'direct', ...(named ? { with: owner } : {}) },
    };
  };

  /**
   * A socket wrapped so a closed one is never written to. `ready` turns
   * true when the device's `hello` has been answered with `welcome`: until
   * then the device counts as away, so nothing reaches it ahead of its
   * welcome and a reply ready in that gap is kept as an alert.
   */
  const wrap = (socket) => ({
    socket,
    ready: false,
    open: () => socket.readyState === 1,
    send(frame) {
      if (socket.readyState === 1) socket.send(JSON.stringify(frame));
    },
    sendBinary(bytes) {
      if (socket.readyState === 1) socket.send(bytes, { binary: true });
    },
    close(code, reason) {
      try {
        socket.close(code, reason);
      } catch {
        socket.terminate?.();
      }
    },
  });

  /** The device's connection when it can be talked to: open and welcomed. */
  const live = (runtime) => (runtime?.conn?.ready && runtime.conn.open() ? runtime.conn : undefined);

  /** Sends to whichever connection the device has now; false when it has none. */
  const sendTo = (deviceId, frame) => {
    const conn = live(devices.get(deviceId));
    if (!conn) return false;
    conn.send(frame);
    return true;
  };

  /**
   * An error the device shows in its status strip, which fits 8
   * characters ("Playback" is its longest word), so `message` is a short
   * word per code. The longer `reason` is for this file's reader and the
   * log lines beside each call; it never goes to the device.
   */
  const fail = (deviceId, code, reason, turnId) => sendTo(deviceId, { type: 'error', code, message: STATUS_TEXT[code] ?? 'Error', ...(turnId ? { turnId } : {}) });

  // --- roster -------------------------------------------------------------

  const agentEntry = async (agentId, sizes) => {
    const definition = onRoster(agentId);
    if (!definition) return undefined;
    const theme = definition.avatar
      ? { seed: toAscii(definition.avatar.seed), hue: definition.avatar.hue, palette: definition.avatar.palette, style: definition.avatar.style }
      : {};
    const art = await avatars.bitmapsFor(agentId, sizes);
    return {
      id: agentId,
      name: clip(definition.name ?? agentId, NAME_LIMIT),
      avatar: { ...theme, ...(art ? { bitmaps: art.bitmaps, hash: art.hash } : {}) },
    };
  };

  const rosterFor = async (runtime) =>
    (await Promise.all(carried(runtime).map((agentId) => agentEntry(agentId, runtime.avatarSizes)))).filter(Boolean);

  // --- alerts -------------------------------------------------------------

  /** Queues an alert for a device and sends it when the device is here. */
  const queueAlert = async (deviceId, agentId, text, { priority = 'normal' } = {}) => {
    const alert = {
      alertId: newId(),
      agentId,
      title: clip(nameOf(agentId), NAME_LIMIT),
      body: screenText(text),
      priority,
      at: now().toISOString(),
    };
    const dropped = await store.enqueue(deviceId, alert);
    if (dropped.length > 0) {
      warn(`pager: ${deviceId}'s alert queue is full (${config.queueLimit}), so its ${dropped.length} oldest unacknowledged alert(s) were dropped`);
    }
    sendTo(deviceId, { type: 'alert', ...alert });
    return alert;
  };

  // --- approvals ----------------------------------------------------------

  const onApprovalRequested = (event) => {
    const forAgent = event.delegatedFrom?.agentId;
    const targets = [];
    for (const runtime of devices.values()) {
      // The device carries the agent the call is for, or the one whose
      // conversation delegated it, and answers that agent's approvals.
      const via = [event.agentId, forAgent].find((agentId) => agentId && runtime.config.agents.includes(agentId)
        && config.approversFor(agentId).has(runtime.config.id));
      if (via) targets.push({ runtime, via });
    }
    if (targets.length === 0) return;
    // The device shows the avatar and name of the agent it carries (`via`),
    // so the title names the caller only when that is another agent.
    const promptFor = (via) => approvalPrompt({
      toolName: event.call?.toolName ?? 'a tool',
      input: event.call?.input,
      origin: event.origin,
      askedBy: via === event.agentId ? undefined : nameOf(event.agentId),
    });
    const entry = { devices: new Map(targets.map(({ runtime, via }) => [runtime.config.id, { via, prompt: promptFor(via) }])) };
    approvals.set(event.requestId, entry);
    for (const [deviceId, asked] of entry.devices) {
      sendTo(deviceId, requestFrame(event.requestId, asked));
    }
  };

  const requestFrame = (requestId, { via, prompt }) => ({
    type: 'approval.request',
    approvalId: requestId,
    agentId: via,
    title: prompt.title,
    detail: prompt.detail,
    approveLabel: prompt.approveLabel,
    denyLabel: prompt.denyLabel,
  });

  const onApprovalResolved = (event) => {
    const entry = approvals.get(event.requestId);
    if (!entry) return;
    approvals.delete(event.requestId);
    for (const deviceId of entry.devices.keys()) {
      sendTo(deviceId, { type: 'approval.resolved', approvalId: event.requestId, outcome: outcomeFor(event, `${CHANNEL}:${deviceId}`) });
    }
  };

  const onApprovalAnswer = (runtime, frame) => {
    const deviceId = runtime.config.id;
    const { approvalId, decision } = frame;
    if (typeof approvalId !== 'string' || (decision !== 'approve' && decision !== 'deny')) {
      return;
    }
    const entry = approvals.get(approvalId);
    if (!entry) {
      // Settled already, or asked by a daemon that has restarted: take it
      // off the screen rather than leave a decision that can't land.
      sendTo(deviceId, { type: 'approval.resolved', approvalId, outcome: 'elsewhere' });
      return;
    }
    const asked = entry.devices.get(deviceId);
    if (!asked) {
      fail(deviceId, 'agent_not_allowed', 'This device is not an approver for that agent.');
      return;
    }
    const settled = gateway.resolveApproval({
      requestId: approvalId,
      answer: decision === 'approve' ? 'once' : 'deny',
      actor: `${CHANNEL}:${deviceId}`,
      shownInFull: asked.prompt.shownInFull,
    });
    if (!settled) {
      approvals.delete(approvalId);
      sendTo(deviceId, { type: 'approval.resolved', approvalId, outcome: 'elsewhere' });
    }
    // Settled: tool.approval-resolved tells every device that was asked.
  };

  // --- voice turns --------------------------------------------------------

  /**
   * A reply the device can't get now is kept as an alert, except a
   * greeting's: a greeting never becomes an alert, so it is dropped.
   */
  const deliverReply = async (runtime, agentId, turnId, reply, timing, { greeting = false } = {}) => {
    const deviceId = runtime.config.id;
    const keepForLater = async (why) => {
      if (greeting) {
        log(`pager: ${deviceId} turn ${turnId}: the device left ${why}, so the greeting is dropped`);
        return;
      }
      if (reply.trim().length > 0) await queueAlert(deviceId, agentId, reply);
    };
    // The device can take over a speaking turn by starting another one.
    const turn = runtime.turn?.turnId === turnId ? runtime.turn : undefined;
    if (turn) turn.phase = 'speaking';
    if (!live(runtime)) {
      // Gone (or back but not yet welcomed) before the answer was ready:
      // kept for it as an alert, sent after its next welcome.
      await keepForLater('before the reply was ready');
      return;
    }
    sendTo(deviceId, { type: 'reply', turnId, agentId, screen: screenText(reply) });
    if (reply.trim().length === 0) {
      sendTo(deviceId, { type: 'state', turnId, agentId, state: 'idle' });
      return;
    }
    const started = Date.now();
    const settings = config.settings(agentId);
    let source;
    try {
      // The soul's voice, read per turn so a soul edit is heard on the next
      // reply; the block's own per-agent voice still wins while it is set.
      source = await speech.tts(speakable(forSpeech(reply)), { agentId, agentVoice: onRoster(agentId)?.voice, voice: settings.voice, fallbackVoice: settings.fallbackVoice, sampleRate: SAMPLE_RATE });
    } catch (error) {
      warn(`pager: text-to-speech failed for ${deviceId} turn ${turnId}: ${errorText(error)}`);
      fail(deviceId, 'tts_failed', 'The reply could not be spoken.', turnId);
      sendTo(deviceId, { type: 'state', turnId, agentId, state: 'idle' });
      return;
    }
    // Whole (a Buffer: the total is known) or streamed (sent as it comes,
    // so the pager talks before the reply is fully spoken). Either way it
    // is shaped for the small speaker and cut at 60 s.
    const whole = Buffer.isBuffer(source);
    const iterator = whole ? [source][Symbol.iterator]() : source[Symbol.asyncIterator]();
    const shape = createSpeakerShaper(config.speech?.speaker ?? {});
    let sent = 0;
    let speaking = false;
    // Speech belongs to the connection its speak.start went to. A device
    // back on a new connection can't place frames without that start.
    let speakingOn;
    let firstAt;
    try {
      while (sent < MAX_SPEECH_BYTES && !turn?.superseded) {
        let next;
        try {
          next = await iterator.next();
        } catch (error) {
          warn(`pager: text-to-speech failed for ${deviceId} turn ${turnId}${speaking ? ' partway' : ''}: ${errorText(error)}`);
          break;
        }
        if (next.done) break;
        let chunk = shape(next.value);
        if (sent + chunk.length > MAX_SPEECH_BYTES) chunk = chunk.subarray(0, MAX_SPEECH_BYTES - sent);
        if (chunk.length === 0) continue;
        const conn = live(runtime);
        if (turn?.superseded) break;
        // Gone, or back on another connection: what's left isn't said.
        if (!conn || (speaking && conn !== speakingOn)) break;
        if (!speaking) {
          speaking = true;
          speakingOn = conn;
          if (turn) turn.speaking = true;
          firstAt = Date.now();
          conn.send({ type: 'state', turnId, agentId, state: 'speaking' });
          conn.send({ type: 'speak.start', turnId, ...(whole ? { bytes: Math.min(source.length - (source.length % 2), MAX_SPEECH_BYTES) } : {}) });
        }
        for (let offset = 0; offset < chunk.length; offset += SPEECH_CHUNK_BYTES) {
          conn.sendBinary(chunk.subarray(offset, Math.min(offset + SPEECH_CHUNK_BYTES, chunk.length)));
        }
        sent += chunk.length;
      }
    } finally {
      // Stopped early (the cap, a device gone): end the provider's stream.
      await iterator.return?.();
    }
    if (turn?.superseded) {
      // A new turn took over: its speech was closed then (turn.stop), and
      // nothing more is said about it.
      log(`pager: ${deviceId} turn ${turnId}: a new turn took over, so the rest of this reply isn't spoken`);
      return;
    }
    const conn = live(runtime);
    if (!conn) {
      // The device left before this reply was all said, and isn't back
      // yet: like a reply ready while it was away, it's kept as an alert.
      if (!greeting) log(`pager: ${deviceId} turn ${turnId}: the device left before the reply was said, so it's kept as an alert`);
      await keepForLater('before the reply was said');
      return;
    }
    if (speaking && conn !== speakingOn) {
      // Back on a new connection partway through: the rest isn't spoken
      // there, but the reply is shown again as text and the turn ends.
      log(`pager: ${deviceId} turn ${turnId}: the device came back on a new connection while this reply was spoken, so it gets the reply as text`);
      conn.send({ type: 'reply', turnId, agentId, screen: screenText(reply) });
      conn.send({ type: 'state', turnId, agentId, state: 'idle' });
      return;
    }
    if (!speaking) {
      fail(deviceId, 'tts_failed', 'The reply could not be spoken.', turnId);
      sendTo(deviceId, { type: 'state', turnId, agentId, state: 'idle' });
      return;
    }
    conn.send({ type: 'speak.end', turnId });
    conn.send({ type: 'state', turnId, agentId, state: 'idle' });
    // One line per spoken turn, timings only: where the wait went, without
    // a word of what was said.
    const spokeMs = Date.now() - started;
    log(timing?.heardMs === undefined && timing
      ? `pager: ${deviceId} turn ${turnId}: greeting, agent answered in ${timing.agentMs} ms, spoken in ${spokeMs} ms`
      : timing
      ? `pager: ${deviceId} turn ${turnId}: heard in ${timing.heardMs} ms, agent answered in ${timing.agentMs} ms, `
        + `spoken in ${spokeMs} ms (${timing.heardMs + timing.agentMs + spokeMs} ms after the device stopped listening)`
      : `pager: ${deviceId} turn ${turnId}: ${sent} bytes of speech, the first after ${firstAt - started} ms`);
  };

  const runTurn = async (runtime, { turnId, agentId, chunks }) => {
    const deviceId = runtime.config.id;
    const pcm = Buffer.concat(chunks);
    const started = Date.now();
    let heard;
    try {
      heard = spokenWords((await speech.stt(pcm, { agentId, sampleRate: SAMPLE_RATE })).text);
    } catch (error) {
      warn(`pager: speech-to-text failed for ${deviceId} turn ${turnId} (${pcm.length} bytes): ${errorText(error)}`);
      fail(deviceId, 'stt_failed', 'Speech-to-text failed.', turnId);
      return;
    }
    const heardMs = Date.now() - started;
    if (heard.length === 0) {
      fail(deviceId, 'nothing_heard', 'Nothing was heard.', turnId);
      return;
    }
    sendTo(deviceId, { type: 'transcript', turnId, text: clip(heard, TRANSCRIPT_LIMIT) });
    await answerTurn(runtime, { turnId, agentId, userMessage: `${PAGER_NOTE}\n\n${heard}`, heardMs });
  };

  /**
   * The part of a turn after hearing: dispatch, then the reply on the
   * screen and spoken. A greeting (a wake turn) runs the same way, except
   * that it never ends in an error or an alert: a greeting that fails, runs
   * long or is overtaken is just dropped.
   */
  const answerTurn = async (runtime, { turnId, agentId, userMessage, heardMs, greeting = false }) => {
    const deviceId = runtime.config.id;
    const key = `${CHANNEL}:${deviceId}:${turnId}`;
    sendTo(deviceId, { type: 'state', turnId, agentId, state: 'thinking' });

    const sessionId = sessionFor(agentId, deviceId);
    rendering.set(sessionId, (rendering.get(sessionId) ?? 0) + 1);
    const shown = { deviceId, turnId, agentId, key, activity: undefined, tasks: new Set() };
    thinking.set(sessionId, shown);
    const doneThinking = () => {
      if (thinking.get(sessionId) === shown) thinking.delete(sessionId);
    };
    let session;
    let repeat;
    const asked = Date.now();
    // A turn that runs long (an agent doing real work) would hold the
    // device on "busy" the whole time. After a while it lets the device
    // go: the screen says so, the device can start another turn, and the
    // answer arrives later as an alert.
    // The device starting another turn hands this one off at once,
    // quietly, since the device has already moved on.
    let handedOff = false;
    let handOffTimer;
    const turnState = runtime.turn?.turnId === turnId ? runtime.turn : undefined;
    if (turnState) turnState.shown = shown;
    const handOffNow = ({ quiet = false } = {}) => {
      if (handedOff) return;
      handedOff = true;
      doneThinking();
      if (turnState) turnState.handedOff = true;
      clearTimeout(handOffTimer);
      if (!quiet) {
        if (!greeting) sendTo(deviceId, { type: 'reply', turnId, agentId, screen: HAND_OFF_SCREEN });
        sendTo(deviceId, { type: 'state', turnId, agentId, state: 'idle' });
      }
      if (runtime.busy === turnId) runtime.busy = undefined;
      if (greeting) {
        log(`pager: ${deviceId} turn ${turnId}: the greeting was ${quiet ? 'overtaken by a new turn' : `still running after ${config.handOffAfterSeconds} s`}, so it is dropped`);
        return;
      }
      log(quiet
        ? `pager: ${deviceId} turn ${turnId}: a new turn took over, so its answer will come as an alert`
        : `pager: ${deviceId} turn ${turnId}: still running after ${config.handOffAfterSeconds} s, so the device is free and the answer will come as an alert`);
    };
    const handOffMs = config.handOffAfterSeconds * 1000;
    if (handOffMs > 0) handOffTimer = setTimeout(() => handOffNow(), handOffMs);
    if (runtime.turn?.turnId === turnId) {
      runtime.turn.phase = 'thinking';
      runtime.turn.handOff = handOffNow;
    }
    try {
      session = await gateway.dispatch({
        sessionId,
        agentId,
        userMessage,
        addressed: true,
        metadata: metadataFor(deviceId, senderTrustFor(config.senderPolicy, deviceId)),
        turnId: key,
        idempotencyKey: key,
        onRepeat: (which) => {
          repeat = which;
        },
      });
    } catch (error) {
      warn(`pager: ${deviceId} turn ${turnId} failed: ${errorText(error)}`);
      if (greeting) {
        if (!handedOff) sendTo(deviceId, { type: 'state', turnId, agentId, state: 'idle' });
        return;
      }
      if (handedOff) {
        await queueAlert(deviceId, agentId, 'The request I was still working on failed.');
        return;
      }
      fail(deviceId, 'turn_failed', 'The agent could not answer.', turnId);
      sendTo(deviceId, { type: 'state', turnId, agentId, state: 'idle' });
      return;
    } finally {
      clearTimeout(handOffTimer);
      doneThinking();
      const left = (rendering.get(sessionId) ?? 1) - 1;
      if (left > 0) rendering.set(sessionId, left);
      else rendering.delete(sessionId);
    }
    if (repeat === 'live') {
      // The device sent this turn again (a reconnect) while its first
      // dispatch was still running. That one was handed off when this one
      // started, so it answers, as an alert. This one only ends the turn
      // on the device, which would otherwise stay on it.
      if (!handedOff) sendTo(deviceId, { type: 'state', turnId, agentId, state: 'idle' });
      return;
    }
    const failure = turnFailureFor(session, key);
    if (greeting && (handedOff || failure !== undefined)) {
      if (failure !== undefined) warn(`pager: ${deviceId} turn ${turnId}: the greeting failed: ${failure}`);
      if (!handedOff) sendTo(deviceId, { type: 'state', turnId, agentId, state: 'idle' });
      return;
    }
    if (handedOff) {
      // The device has moved on: the outcome is an alert, kept until seen.
      const answer = failure !== undefined ? `That didn't work: ${failure}` : turnReplyFor(session, key) ?? '';
      if (answer.trim().length > 0) await queueAlert(deviceId, agentId, answer);
      return;
    }
    if (failure !== undefined) {
      fail(deviceId, 'turn_failed', failure, turnId);
      sendTo(deviceId, { type: 'state', turnId, agentId, state: 'idle' });
      return;
    }
    await deliverReply(runtime, agentId, turnId, turnReplyFor(session, key) ?? '', { heardMs, agentMs: Date.now() - asked }, { greeting });
  };

  const finishListening = (runtime) => {
    const listening = runtime.listen;
    dropListen(runtime);
    startTurn(runtime, listening.turnId, 'hearing', () => runTurn(runtime, listening));
  };

  /** Marks the device busy with a turn and runs it; see `takeOver` for what a new push-to-talk does to it. */
  const startTurn = (runtime, turnId, phase, run) => {
    runtime.busy = turnId;
    // hearing -> thinking -> speaking; the device can take over the last two.
    const turn = { turnId, phase, superseded: false };
    turn.stop = () => {
      turn.superseded = true;
      if (runtime.busy === turn.turnId) runtime.busy = undefined;
      // Closed now, not when the provider's next chunk comes: the device
      // must see this speech end before the new turn's begins.
      if (turn.speaking) sendTo(runtime.config.id, { type: 'speak.end', turnId: turn.turnId });
    };
    runtime.turn = turn;
    track(run().finally(() => {
      if (runtime.busy === turnId) runtime.busy = undefined;
      if (runtime.turn === turn) runtime.turn = undefined;
    }));
  };

  /**
   * `wake`: the device was just switched on, and the agent greets its owner.
   * Like `listen.stop` with no audio: no speech-to-text and no transcript.
   * A greeting never takes over a turn already running; that gets `busy`.
   */
  const onWake = (runtime, frame) => {
    const deviceId = runtime.config.id;
    const { turnId, agentId, reason } = frame;
    if (typeof turnId !== 'string' || !TURN_ID.test(turnId) || !turnId.startsWith(WAKE_TURN_PREFIX)) {
      fail(deviceId, 'turn_failed', `A wake turnId is a turnId that starts with ${WAKE_TURN_PREFIX}.`);
      return;
    }
    if (typeof agentId !== 'string' || !carried(runtime).includes(agentId)) {
      fail(deviceId, 'agent_not_allowed', 'This device does not carry that agent.', turnId);
      return;
    }
    if (!admitsSender(config.senderPolicy, deviceId)) {
      fail(deviceId, 'agent_not_allowed', 'This device may not start conversations: it is not one of the principals.', turnId);
      return;
    }
    if (reason !== 'power_on' || runtime.config.greetOnWake === false) {
      // Off for this device, or a reason from a later protocol: nothing to say.
      sendTo(deviceId, { type: 'state', turnId, agentId, state: 'idle' });
      return;
    }
    if (runtime.listen || runtime.busy) {
      log(`pager: ${deviceId} turn ${turnId}: busy, so no greeting (${runtime.listen ? 'a recording is open' : `turn ${runtime.busy} is running`})`);
      fail(deviceId, 'busy', 'Still on the last turn.', turnId);
      return;
    }
    const owner = runtime.config.owner !== undefined && isPrincipal(config.senderPolicy, deviceId) ? runtime.config.owner : undefined;
    const userMessage = wakeNote({ owner, moment: wakeMoment(now(), config.timeZone) });
    startTurn(runtime, turnId, 'thinking', () => answerTurn(runtime, { turnId, agentId, userMessage, greeting: true }));
  };

  /**
   * A new push-to-talk while a turn is still going takes over: a thinking
   * turn is handed off (its answer comes as an alert), a speaking one stops
   * talking. Only a turn still being transcribed (a second or two) keeps
   * the device busy.
   */
  const takeOver = (runtime) => {
    const turn = runtime.turn;
    if (!turn || turn.turnId !== runtime.busy) return;
    if (turn.phase === 'thinking') turn.handOff?.({ quiet: true });
    else if (turn.phase === 'speaking') turn.stop();
  };

  const onListenStart = (runtime, frame) => {
    const deviceId = runtime.config.id;
    const { turnId, agentId } = frame;
    if (typeof turnId !== 'string' || !TURN_ID.test(turnId)) {
      fail(deviceId, 'turn_failed', 'turnId must be 8 to 32 letters, digits, - or _.');
      return;
    }
    if (typeof agentId !== 'string' || !carried(runtime).includes(agentId)) {
      fail(deviceId, 'agent_not_allowed', 'This device does not carry that agent.', turnId);
      return;
    }
    if (!admitsSender(config.senderPolicy, deviceId)) {
      fail(deviceId, 'agent_not_allowed', 'This device may not start conversations: it is not one of the principals.', turnId);
      return;
    }
    const inFlight = runtime.turn;
    if (inFlight?.turnId === turnId) {
      // The device lost its connection during this turn and asks after it
      // again on the new one. It is the same turn, not a new press: it
      // carries on and answers here, and the audio sent with this
      // `listen.start` is not recorded. A thinking turn says so now; a
      // handed-off one is over for the device (its answer comes as an
      // alert); one being heard or spoken has its next frame on the way.
      log(`pager: ${deviceId} turn ${turnId}: sent again over a new connection, so the turn carries on there`);
      if (inFlight.phase === 'thinking') {
        sendTo(deviceId, { type: 'state', turnId, agentId, state: inFlight.handedOff ? 'idle' : 'thinking' });
        const doing = inFlight.handedOff ? undefined : inFlight.shown?.activity;
        if (doing !== undefined) sendTo(deviceId, { type: 'activity', turnId, agentId, activity: doing });
      }
      return;
    }
    if (runtime.listen) {
      if (runtime.listen.turnId === turnId) return; // the same press, sent again
      // A new press means the device has given up on the last recording,
      // whose stop never came: it is dropped, not left to block the device.
      log(`pager: ${deviceId} turn ${runtime.listen.turnId}: dropped for a new recording (${runtime.listen.bytes} bytes, never stopped)`);
      dropListen(runtime);
    }
    if (runtime.busy) takeOver(runtime);
    if (runtime.busy) {
      log(`pager: ${deviceId} turn ${turnId}: busy, the last turn (${runtime.busy}) is still being transcribed`);
      fail(deviceId, 'busy', 'Still on the last turn.', turnId);
      return;
    }
    const listening = { turnId, agentId, chunks: [], bytes: 0 };
    listening.timer = setTimeout(() => {
      if (runtime.listen !== listening) return;
      if (listening.bytes > 0) {
        log(`pager: ${deviceId} turn ${turnId}: no listen.stop within ${Math.round(listenTimeoutMs / 1000)} s, so the recording ends here (${listening.bytes} bytes)`);
        finishListening(runtime);
      } else {
        log(`pager: ${deviceId} turn ${turnId}: no listen.stop and no audio within ${Math.round(listenTimeoutMs / 1000)} s, so the recording is dropped`);
        dropListen(runtime);
      }
    }, listenTimeoutMs);
    listening.timer.unref?.();
    runtime.listen = listening;
    track(store.setActiveAgent(deviceId, agentId));
  };

  const onAudio = (runtime, data) => {
    const listening = runtime.listen;
    if (!listening) return;
    const room = MAX_UTTERANCE_BYTES - listening.bytes;
    const piece = data.length > room ? data.subarray(0, room) : data;
    listening.chunks.push(Buffer.from(piece));
    listening.bytes += piece.length;
    if (listening.bytes >= MAX_UTTERANCE_BYTES) {
      // 30 s is the cap: what came is the utterance.
      finishListening(runtime);
    }
  };

  // --- frames -------------------------------------------------------------

  const onHello = async (runtime, conn, frame) => {
    const deviceId = runtime.config.id;
    const sizes = Array.isArray(frame.avatarSizes) ? frame.avatarSizes : [];
    runtime.avatarSizes = [...new Set(sizes.filter((size) => Number.isInteger(size) && size > 0 && size <= 200))].slice(0, MAX_AVATAR_SIZES);
    const state = await store.get(deviceId);
    const agents = await rosterFor(runtime);
    if (runtime.conn !== conn || !conn.open()) return;
    const ids = agents.map((agent) => agent.id);
    const activeAgentId = ids.includes(state.activeAgentId) ? state.activeAgentId
      : ids.includes(runtime.config.defaultAgent) ? runtime.config.defaultAgent : ids[0];
    // From here to the last alert nothing is awaited: whatever is queued
    // now goes out below, and anything queued later goes out as it comes,
    // so an alert or a kept reply is never stranded (at worst sent twice,
    // under the same alertId).
    conn.ready = true;
    conn.send({ type: 'welcome', protocol: PROTOCOL, agents, activeAgentId, time: now().toISOString() });
    // Still pending: put back on the screen a prompt a dropped connection lost.
    for (const [requestId, entry] of approvals) {
      const asked = entry.devices.get(deviceId);
      if (asked) conn.send(requestFrame(requestId, asked));
    }
    for (const alert of state.alerts) {
      conn.send({ type: 'alert', ...alert });
    }
  };

  const onFrame = (runtime, conn, data) => {
    let frame;
    try {
      frame = JSON.parse(data.toString('utf8'));
    } catch {
      return;
    }
    if (frame === null || typeof frame !== 'object' || typeof frame.type !== 'string') return;
    const deviceId = runtime.config.id;
    switch (frame.type) {
      case 'hello':
        track(onHello(runtime, conn, frame));
        return;
      case 'agent.select':
        if (typeof frame.agentId === 'string' && carried(runtime).includes(frame.agentId)) {
          track(store.setActiveAgent(deviceId, frame.agentId));
        } else {
          fail(deviceId, 'agent_not_allowed', 'This device does not carry that agent.');
        }
        return;
      case 'listen.start':
        onListenStart(runtime, frame);
        return;
      case 'listen.stop':
        if (runtime.listen && runtime.listen.turnId === frame.turnId) finishListening(runtime);
        return;
      case 'listen.cancel':
        if (runtime.listen && runtime.listen.turnId === frame.turnId) dropListen(runtime);
        return;
      case 'wake':
        onWake(runtime, frame);
        return;
      case 'approval.answer':
        onApprovalAnswer(runtime, frame);
        return;
      case 'alert.ack':
        if (typeof frame.alertId === 'string') track(store.acknowledge(deviceId, frame.alertId));
        return;
      case 'status':
      default:
        // Informational, or a type from a later protocol: ignored.
    }
  };

  const onConnection = (device, socket, remote) => {
    const runtime = devices.get(device.id);
    if (stopping || !runtime) {
      socket.close(1001, 'stopping');
      return;
    }
    const previous = runtime.conn;
    const conn = wrap(socket);
    runtime.conn = conn;
    // Audio from the old socket is half an utterance nobody will finish.
    dropListen(runtime);
    if (previous) previous.close(4000, 'replaced by a new connection');
    log(`pager: ${device.id} connected from ${remote}`);
    socket.on('message', (data, isBinary) => {
      if (runtime.conn !== conn) return;
      const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      if (isBinary) onAudio(runtime, bytes);
      else onFrame(runtime, conn, bytes);
    });
    socket.on('close', () => {
      if (runtime.conn === conn) {
        runtime.conn = undefined;
        dropListen(runtime);
        log(`pager: ${device.id} disconnected`);
      }
    });
    socket.on('error', (error) => warn(`pager: ${device.id}'s connection: ${errorText(error)}`));
  };

  // --- what the gateway hears from us -------------------------------------

  /**
   * A pager turn finished that no dispatch here was waiting on: one the
   * daemon recovered after a restart. Its reply goes to the device as an
   * alert, since nothing else would ever show it.
   */
  const reportUnrendered = async (sessionId) => {
    const routing = await gateway.sessionRouting(sessionId);
    const metadata = routing?.metadata;
    if (metadata?.channel !== CHANNEL || typeof metadata.pagerDevice !== 'string' || routing.unaddressed === true) return;
    if (!devices.has(metadata.pagerDevice) || typeof routing.reply !== 'string' || routing.reply.trim().length === 0) return;
    await queueAlert(metadata.pagerDevice, routing.agentId, routing.reply);
  };

  /**
   * The core's activity feed (`session.activity`, Stratus 0.15.5 and later):
   * a device thinking on a turn is told what the agent is doing in the
   * tool's own words, and what a background task that turn started is
   * doing, only when the words change. Never once the turn has handed off
   * or ended. An older core sends none, and the device shows thinking as
   * before.
   *
   * A session runs one turn at a time, and a device's new turn can wait
   * behind one it handed off, or behind a turn core started there (a task's
   * result). Words with no task are the running turn's, so they are shown
   * only while the host's `activeTurnId` names this turn (every core with
   * the feed has it); a task counts as this turn's only if it started then.
   */
  const running = (sessionId, shown) => gateway.activeTurnId?.(sessionId) === shown.key;
  const showActivity = (event) => {
    const shown = typeof event.sessionId === 'string' ? thinking.get(event.sessionId) : undefined;
    if (!shown || typeof event.activity !== 'string') return;
    if (event.taskId === undefined ? !running(event.sessionId, shown) : !shown.tasks.has(event.taskId)) return;
    const activity = clip(event.activity, ACTIVITY_LIMIT);
    if (activity.length === 0 || activity === shown.activity) return;
    shown.activity = activity;
    sendTo(shown.deviceId, { type: 'activity', turnId: shown.turnId, agentId: shown.agentId, activity });
  };

  const onBusEvent = (event) => {
    if (stopping || !event) return;
    if (event.type === 'session.activity') {
      showActivity(event);
      return;
    }
    if (event.type === 'task.started') {
      const shown = thinking.get(event.sessionId);
      if (shown && running(event.sessionId, shown)) shown.tasks.add(event.taskId);
      return;
    }
    if (event.type === 'tool.approval-requested') {
      onApprovalRequested(event);
      return;
    }
    if (event.type === 'tool.approval-resolved') {
      onApprovalResolved(event);
      return;
    }
    if (event.type === 'session.completed' && typeof event.sessionId === 'string'
      && event.sessionId.startsWith(`${CHANNEL}:`) && !rendering.has(event.sessionId) && gateway.sessionRouting) {
      track(reportUnrendered(event.sessionId));
    }
  };

  /** The agent hears its own alert in the device's session, when another session sent it. */
  const hearOwnPost = (address, deviceId, text) => {
    const speaker = address.speaker;
    if (!speaker || !gateway.observe) return;
    const sessionId = sessionFor(address.agentId, deviceId);
    if (sessionId === speaker.sessionId) return;
    track(gateway.observe({
      sessionId,
      agentId: address.agentId,
      message: `(Your own alert to this pager, sent from another session): ${text}`,
      metadata: metadataFor(deviceId, leastTrusted('agent', speaker.trust)),
    }));
  };

  /** Every connected device's roster, sent again. */
  const sendRosters = async () => {
    for (const runtime of devices.values()) {
      const conn = live(runtime);
      if (stopping || !conn) continue;
      const agents = await rosterFor(runtime);
      if (runtime.conn === conn) conn.send({ type: 'roster', agents });
    }
  };

  const agentsCarried = () => [...new Set([...devices.values()].flatMap((runtime) => carried(runtime)))];

  return {
    name: CHANNEL,

    /** An agent's definition from the roster, for resolving its credentials. */
    agentDefinition: (agentId) => onRoster(agentId),

    /** The port the server listens on, once started (useful with port 0). */
    get port() {
      return boundPort;
    },

    async start(host) {
      gateway = host;
      stopping = false;
      unsubscribe = host.bus.subscribe(onBusEvent);
      if (devices.size === 0) {
        warn('pager: no devices are configured, so nothing listens. Add one under devices (pager-setup token <deviceId> prints its entry).');
        return;
      }
      // Avatars are fetched while devices can already connect, so a slow
      // image host never holds up the daemon's start; each connected
      // device gets its roster again once they are in.
      // An `agents` entry for an agent no device carries is a typo or a
      // stale id (ids are exact: `mia`, not `Mia`), and its avatar would
      // never be seen: said once, at start.
      const carriedNow = agentsCarried();
      for (const agentId of config.agentEntries) {
        if (!carriedNow.includes(agentId)) {
          warn(`pager: agents.${agentId} has settings, but no device carries an agent with exactly that id on this roster (${carriedNow.join(', ') || 'none'}), so they are unused.`);
        }
      }
      const withArt = carriedNow.some((agentId) => config.settings(agentId).epaperAvatar || config.settings(agentId).avatar);
      track(avatars.refresh(carriedNow).then(() => {
        log(`pager: avatars: ${carriedNow.map((agentId) => `${agentId} (${avatars.describe(agentId)})`).join(', ')}`);
        return withArt ? sendRosters() : undefined;
      }));
      server = createPagerServer({
        host: config.listen.host,
        port: config.listen.port,
        devices: config.devices,
        onConnection,
        warn,
        trustProxy: config.listen.trustProxy,
        ...(pingIntervalMs ? { pingIntervalMs } : {}),
      });
      try {
        ({ port: boundPort } = await server.start());
      } catch (error) {
        // Not started: the gateway reports the channel down and calls
        // stop(), rather than counting a pager nobody can reach as up.
        await server.stop().catch(() => {});
        server = undefined;
        throw new Error(`pager: could not listen on ${config.listen.host}:${config.listen.port}: ${errorText(error)}`);
      }
      log(`pager: listening on ws://${config.listen.host}:${boundPort}/v1/device for ${devices.size} device(s)${config.listen.trustProxy ? ', taking the client address from a proxy on this machine (listen.trustProxy)' : ''}`);
    },

    async stop() {
      stopping = true;
      unsubscribe?.();
      unsubscribe = undefined;
      for (const runtime of devices.values()) {
        runtime.conn?.close(1001, 'stopping');
        runtime.conn = undefined;
        dropListen(runtime);
      }
      await server?.stop();
      server = undefined;
      await Promise.race([
        Promise.allSettled([...inFlight]),
        new Promise((resolve) => setTimeout(resolve, drainTimeoutMs).unref?.()),
      ]);
      await store.settle();
    },

    /** A soul edited or removed: fetch avatars again and send every device its roster. */
    reload() {
      reloading = reloading.catch(() => {}).then(async () => {
        if (stopping || !gateway) return;
        await avatars.refresh(agentsCarried());
        await sendRosters();
      });
      return reloading;
    },

    /**
     * A pager address is a device id. The device must exist and carry the
     * agent; anything else is refused now, not at the first post.
     */
    async resolveOutbound(address) {
      const deviceId = String(address.to ?? '').trim();
      const runtime = devices.get(deviceId);
      if (!runtime) {
        const known = [...devices.keys()];
        throw new Error(`pager: there is no device ${JSON.stringify(deviceId)}${known.length > 0 ? `; the devices are ${known.join(', ')}` : ''}.`);
      }
      if (!runtime.config.agents.includes(address.agentId)) {
        throw new Error(`pager: ${deviceId} does not carry ${address.agentId}, so ${address.agentId} cannot post to it.`);
      }
      return {
        post: async (text) => {
          const alert = await queueAlert(deviceId, address.agentId, text);
          hearOwnPost(address, deviceId, text);
          return { channel: CHANNEL, ts: alert.alertId };
        },
      };
    },
  };
};
