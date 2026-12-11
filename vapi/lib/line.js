import { createHash } from 'node:crypto';
import { isVapiControlUrl, sayOnCall } from './control.js';
import { FILLER, toolFiller } from './fillers.js';
import { openReply, QUIET_MS } from './speech.js';
import { createSpeakable } from './speakable.js';
import { isStopPhrase } from './stop.js';
import { turnFailureFor, turnKeyFor, turnReplyFor } from './turns.js';
import { activityOf, askVoice, recentTurns } from './voice.js';

/**
 * The agent's side of each call: caller turns in, the agent's words out.
 *
 * Every caller turn that gets past the request checks is dispatched into
 * the call's session (`vapi:<agent>:<call id>`) with an idempotency key from
 * the call, the turn's position and its words, so a request Vapi sends
 * again never runs a second turn. The dispatch opts into merged turns:
 * speech while a turn runs joins it, or the one after it.
 *
 * What the agent says reaches the caller by one rule, whoever started the
 * turn: the call's text, read off the bus and made speakable a sentence at
 * a time, goes to the model request that holds the line. A new request
 * takes the line over (Vapi has given up on the old one). With no request
 * holding it:
 * - after a handoff, or for a turn nobody here started (a background
 *   task's result), the words are kept and said through the call's
 *   control URL when the turn ends;
 * - after the caller talked over the reply (Vapi closed the request), the
 *   rest of that turn stays in the session, unsaid.
 *
 * A request that holds the line hears a filler after `fillerAfterSeconds`
 * of silence and hands off after `handOffAfterSeconds` without a word from
 * the agent, so Vapi never times out waiting. When the agent starts a tool
 * on the call's session before saying anything, the filler goes out then,
 * saying what's starting (`toolFiller`); a request hears one filler at
 * most. A turn that is only a stop phrase aborts the session's turns and
 * tasks instead of being dispatched.
 * No approval can be given on a call: one asked from a call's session is
 * denied as undeliverable.
 *
 * When Vapi says the call is over (`end`), the call is forgotten: nothing
 * more is said on it, whether a handed-off turn ends later or the summary
 * turn speaks. Its words stay in the session.
 *
 * The agent can hang up (`hangUp`, the `call.hangup` tool): the request
 * holding the line is answered with what was said so far, and the goodbye
 * goes through the control URL with `endCallAfterSpoken`, after any words
 * still owed. From then on nothing is said on the call and a caller request
 * runs no turn, though the agent's turn goes on. A caller request that comes
 * while the hang-up is out waits for it. If Vapi won't take it, the call
 * goes on as before, that request included.
 *
 * With a voice layer (lib/voice.js), the filler and the handoff line come
 * from a fast model with no tools: the filler is a line it was asked for
 * when the request came in, the handoff line one asked for shortly before
 * the handoff, given the tools the agent started, and followed by the fixed
 * promise to report back. A line that isn't back in time, or doesn't come,
 * leaves the fixed one; it never replaces the agent's words, and a request
 * whose answer ends cuts off what it still asked for.
 *
 * Each request that waits on the agent logs one timing line when its answer
 * ends: when the filler and the first sentence went out and when and how
 * the answer ended, in ms from when the request came in, and how many
 * sentences it carried. Never the words, never the caller's number.
 */

export { FILLER };
export const HANDOFF = "I'm working on that and I'll tell you when it's done.";
/** What follows the voice layer's handoff line, so the promise to report back is always said. */
export const HANDOFF_TAIL = "I'll tell you when it's done.";
export const STOPPED = "Okay, I've stopped.";
export const NOTHING_TO_STOP = 'Okay.';
export const TURN_FAILED = "Sorry, I couldn't finish that.";
export const RESTARTING = "I'm restarting. Please call back in a minute.";
export const SHUTTING_DOWN = "I'm shutting down, so I can't answer that now.";
/** How long before the handoff its voice line is asked for (half the wait at most). */
export const VOICE_LEAD_MS = 2_000;
/** Calls remembered at once; the oldest without an open request is forgotten first. */
export const CALL_LIMIT = 200;

export const sessionIdFor = (agentId, callId) => `vapi:${agentId}:${callId}`;

/** The last four digits only: enough to tell callers apart, not to dial them. */
export const masked = (number) => (typeof number === 'string' && number.length > 4 ? `…${number.slice(-4)}` : 'an unknown number');

const textOf = (content) => {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('\n');
  }
  return '';
};

/** The note the call's first dispatch starts with: the plugin's words, not the caller's. */
export const callNote = ({ caller, greeting, summary = false }) => [
  `(A phone call, through Vapi, from the caller on this line's allow list: the number ending ${masked(caller).replace('…', '')}.`,
  'Their speech reaches you as text, so expect transcription slips, and your reply is spoken aloud.',
  'Answer in short spoken sentences, with no markdown, lists, links or code. If something needs a link, code or a file, send it to a text channel with message.send and say that you did.',
  'For work that takes more than a few seconds, start it as a background task if you can and say you will report back.',
  'Nothing can be approved on a call: a tool that needs approval is denied.',
  ...(summary ? ['When the call ends you get one more turn, to post a written summary, so you can promise to send something then.'] : []),
  ...(greeting ? [`You have already greeted them with: "${greeting}"`] : []),
].join(' ') + ')';

/**
 * The caller's new words in a request: the user messages after the agent
 * last spoke and after the last turn dispatched for this call, past `after`
 * (where the passcode gate let the call through). `index` is the last user
 * message's position, which with the words makes the turn's key.
 */
const newWords = (messages, after, heard) => {
  let lastAssistant = -1;
  let lastUser = -1;
  messages.forEach((message, index) => {
    if (index < after) return;
    if (message?.role === 'assistant') lastAssistant = index;
    if (message?.role === 'user') lastUser = index;
  });
  if (lastUser < 0 || lastUser < lastAssistant) {
    return { index: lastUser, words: [] };
  }
  const start = Math.max(after, lastAssistant + 1, heard + 1);
  const words = messages
    .slice(start, lastUser + 1)
    .filter((message) => message?.role === 'user')
    .map((message) => textOf(message.content).trim())
    .filter((text) => text.length > 0);
  return { index: lastUser, words, lastText: textOf(messages[lastUser].content).trim() };
};

/** What a caller message gained since it was dispatched, when Vapi resends it longer. */
const added = (now, before) => (now.startsWith(before) ? now.slice(before.length).trim() : now);

/** A failure as one line for the log: a thrown error or a failed turn's error. */
const describe = (failure) => {
  const text = typeof failure === 'string' ? failure : typeof failure?.message === 'string' ? failure.message : String(failure);
  return text.replace(/\s+/g, ' ').trim();
};

/** The timing line of a request's answer, from what `hold.timing` recorded. */
const timingLine = (call, hold, ending, at) => {
  const { received, filler, first, sentences } = hold.timing;
  const ms = (time) => `${Math.max(0, Math.round(time - received))} ms`;
  return [
    `vapi: call ${call.callId} to ${call.agent.id}, turn timing:`,
    [
      ...(filler === undefined ? [] : [`${hold.timing.voiced ? 'voice filler' : 'filler'} at ${ms(filler)}`]),
      ...(first === undefined ? [] : [`first sentence at ${ms(first)}`]),
      `${ending} at ${ms(at)}`,
      `${sentences} sentence${sentences === 1 ? '' : 's'}`,
      ...(hold.stream ? [] : ['not streamed']),
    ].join(', '),
  ].join(' ') + '.';
};

export const createLine = ({ gateway, fetch, log = () => {}, warn = () => {}, callLimit = CALL_LIMIT, now = Date.now, quietMs = QUIET_MS }) => {
  const calls = new Map(); // sessionId -> call state
  const saying = new Set();
  let stopped = false;

  const callFor = ({ agent, callId, caller }) => {
    const sessionId = sessionIdFor(agent.id, callId);
    let call = calls.get(sessionId);
    if (!call) {
      call = {
        agent,
        callId,
        caller,
        sessionId,
        controlUrl: undefined,
        heard: -1,
        last: undefined,
        introduced: false,
        hold: undefined,
        dropping: false,
        owed: [],
        speech: createSpeakable(),
        streamed: false,
        stops: 0,
        inFlight: 0,
        turns: 0,
        ended: false,
        toldFailure: undefined,
        sayingNow: undefined,
        hangingUp: undefined,
        hangUpSettled: undefined,
        voiceWarned: false,
      };
      calls.set(sessionId, call);
      // Oldest first, never one with an open request or a turn of its own still running: its
      // words are owed. A call kept that way is forgotten at a later new call, once it has settled.
      for (const other of calls.values()) {
        if (calls.size <= callLimit) break;
        if (other !== call && other.hold === undefined && other.inFlight === 0) calls.delete(other.sessionId);
      }
    }
    return call;
  };

  const clearTimers = (hold) => {
    clearTimeout(hold.filler);
    clearTimeout(hold.handoff);
    clearTimeout(hold.handoffAsk);
    // What the voice layer still works on is for this request only.
    hold.voice?.controller.abort();
  };

  /**
   * Asks the voice layer for a request's `moment` line ('opening' or
   * 'handoff'); it is used if it's back when needed. A failure is warned
   * once per call, never with the key; one cut off by the request ending
   * is no failure.
   */
  const askVoiceFor = (call, hold, moment) => {
    const voice = hold.voice;
    const asked = { line: undefined };
    voice[moment] = asked;
    askVoice({ fetch, voice: call.agent.voiceLayer, moment, turns: voice.turns, activity: [...voice.activity], signal: voice.controller.signal }).then((result) => {
      if (result.line !== undefined) {
        asked.line = result.line;
        return;
      }
      if (result.aborted || call.voiceWarned) return;
      call.voiceWarned = true;
      warn(`vapi: the voice layer for ${call.agent.id} had no line on call ${call.callId} (${result.why}), so the fixed lines stand in. Said once per call.`);
    });
  };

  /** Logs a timed request's timing line, once, when its answer ends. */
  const timed = (call, hold, ending) => {
    if (hold.timing === undefined) return;
    log(timingLine(call, hold, ending, now()));
    hold.timing = undefined;
  };

  /** Ends a request's answer; the line is free unless a newer request holds it. */
  const release = (call, hold, ending = 'done') => {
    clearTimers(hold);
    hold.reply.end();
    timed(call, hold, ending);
    if (call.hold === hold) {
      call.hold = undefined;
    }
  };

  /** Writes one of the agent's sentences to a request's answer. False when it could not go out. */
  const sayTo = (hold, sentence) => {
    if (!hold.reply.write(sentence)) return false;
    if (hold.timing) {
      hold.timing.first ??= now();
      hold.timing.sentences += 1;
    }
    return true;
  };

  const armHandoff = (call, hold) => {
    clearTimeout(hold.handoff);
    clearTimeout(hold.handoffAsk);
    const handOffMs = call.agent.handOffAfterSeconds * 1000;
    if (hold.voice) {
      // A new wait gets a line asked for near its own end, with the tools started by then.
      hold.voice.handoff = undefined;
      hold.handoffAsk = setTimeout(() => {
        if (call.hold === hold) askVoiceFor(call, hold, 'handoff');
      }, handOffMs - Math.min(VOICE_LEAD_MS, handOffMs / 2));
    }
    hold.handoff = setTimeout(() => {
      if (call.hold !== hold) return;
      hold.handedOff = true;
      const progress = hold.voice?.handoff?.line;
      hold.reply.write(progress === undefined ? HANDOFF : `${progress} ${HANDOFF_TAIL}`);
      log(`vapi: call ${call.callId} to ${call.agent.id} handed off after ${call.agent.handOffAfterSeconds}s without a word; the rest is said through the control URL.`);
      release(call, hold, 'handed off');
    }, handOffMs);
  };

  /**
   * Says owed words through the control URL, one request at a time so the
   * caller hears them in order: words owed while one is out go after it,
   * unless a request has taken the line and says them first. If one fails,
   * it is owed again with everything behind it, for the caller's next turn,
   * unless the caller stopped meanwhile.
   */
  const sayLater = (call) => {
    if (call.sayingNow !== undefined || call.owed.length === 0) return;
    const said = (async () => {
      while (call.owed.length > 0 && call.hold === undefined) {
        const sentences = call.owed;
        const stops = call.stops;
        call.owed = [];
        const why = await sayOnCall({ fetch, controlUrl: call.controlUrl, publicKey: call.agent.secrets.publicKey, content: sentences.join(' ') });
        if (why !== undefined) {
          const kept = !call.ended && call.stops === stops;
          if (kept) call.owed = [...sentences, ...call.owed];
          const after = kept ? 'It is said at the caller\'s next turn.' : call.ended ? 'The call has ended.' : 'The caller has stopped since, so it is dropped.';
          warn(`vapi: could not say the end of a turn on call ${call.callId} to ${call.agent.id} (${why}). ${after}`);
          return;
        }
      }
    })().finally(() => {
      call.sayingNow = undefined;
      saying.delete(said);
    });
    call.sayingNow = said;
    saying.add(said);
  };

  /** Words for the caller: to the request holding the line, kept for later, or dropped after an interruption. */
  const deliver = (call, sentences) => {
    if (call.ended || call.hangingUp !== undefined) return;
    for (const sentence of sentences) {
      if (call.hold && sayTo(call.hold, sentence)) {
        // Only words that went out keep the caller listening: a reply that doesn't stream holds them till it ends.
        if (call.hold.stream) armHandoff(call, call.hold);
      } else if (!call.dropping) {
        call.owed.push(sentence);
      }
    }
  };

  /**
   * A request takes the line: an older one is ended, and words owed are said
   * first. A request that waits on the agent (`waits`) is timed from
   * `received`, when it came in.
   */
  const holdLine = (call, response, stream, { waits = true, received = now(), voiceTurns } = {}) => {
    if (call.hold) {
      release(call, call.hold, 'replaced by a newer request');
    }
    // Vapi reads the flush token out when its chunking is off, so only ask for flushes when it's on (its default).
    const flushes = call.agent.voice?.chunkPlan?.enabled !== false;
    const hold = { reply: openReply(response, { stream, flushes, quietMs }), stream };
    if (waits) {
      hold.timing = { received, filler: undefined, first: undefined, sentences: 0 };
    }
    call.hold = hold;
    call.dropping = false;
    response.on('close', () => {
      if (!hold.reply.ended && call.hold === hold) {
        // Vapi gave up on this request: the caller talked over the reply.
        // The turn goes on; what it says from here stays in the session.
        clearTimers(hold);
        timed(call, hold, 'closed by Vapi');
        call.hold = undefined;
        call.dropping = true;
      }
    });
    const owed = call.owed;
    call.owed = [];
    for (const sentence of owed) sayTo(hold, sentence);
    if (waits) {
      if (stream && call.agent.voiceLayer && voiceTurns) {
        hold.voice = { turns: voiceTurns, activity: [], controller: new AbortController(), opening: undefined, handoff: undefined };
        if (call.agent.fillerAfterSeconds > 0) askVoiceFor(call, hold, 'opening');
      }
      if (stream && call.agent.fillerAfterSeconds > 0) {
        hold.filler = setTimeout(() => {
          if (call.hold !== hold || hold.reply.spoke) return;
          const line = hold.voice?.opening?.line;
          if (hold.reply.write(line ?? FILLER, { flush: true }) && hold.timing) {
            hold.timing.filler = now();
            hold.timing.voiced = line !== undefined;
          }
        }, call.agent.fillerAfterSeconds * 1000);
      }
      armHandoff(call, hold);
    }
    return hold;
  };

  /**
   * The agent starts a tool before saying anything to the request holding
   * the line: the caller hears what's starting now, rather than the plain
   * filler when the timer runs out. A request hears one filler at most, and
   * none once the agent has said something; a tool in another session (a
   * background task's) leaves the wait to the timer.
   *
   * A tool call also ends the words before it. A provider that runs its own
   * tool loop sends no model response in between, so what the agent said
   * is said first, even a sentence it left unfinished.
   */
  const toolStarted = (call, toolCall) => {
    deliver(call, call.speech.flush());
    const hold = call.hold;
    const doing = toolCall?.toolName === 'call.hangup' ? undefined : activityOf(toolCall);
    if (hold?.voice && doing !== undefined && !hold.voice.activity.includes(doing)) hold.voice.activity.push(doing);
    if (!hold?.stream || hold.timing === undefined || hold.reply.spoke || !(call.agent.fillerAfterSeconds > 0) || call.hangingUp !== undefined) return;
    const filler = toolFiller(toolCall);
    if (filler === undefined) return;
    const line = hold.voice?.opening?.line;
    if (!hold.reply.write(line ?? filler, { flush: true })) return;
    clearTimeout(hold.filler);
    hold.timing.filler = now();
    hold.timing.voiced = line !== undefined;
  };

  const stopCall = (call, response, stream) => {
    const reason = 'Stopped by the caller on the phone.';
    const turns = gateway.abortTurns?.(call.sessionId, reason) ?? 0;
    const tasks = gateway.stopTasks?.(call.sessionId, `vapi caller ${masked(call.caller)}`)?.open ?? 0;
    call.stops += 1;
    call.speech.discard();
    call.owed = [];
    const hold = holdLine(call, response, stream, { waits: false });
    hold.reply.write(turns + tasks > 0 ? STOPPED : NOTHING_TO_STOP);
    release(call, hold);
    // What the stopped turn, or a stopped task's notice, still says is not for the caller.
    call.dropping = turns + tasks > 0;
    log(`vapi: the caller stopped ${turns} turn(s) and ${tasks} task(s) on call ${call.callId} to ${call.agent.id}.`);
  };

  /** One caller turn, after the request checks. Ends `response` when its answer is done. */
  const turn = async ({ agent, callId, caller, controlUrl, messages, after, stream, response, received = now() }) => {
    const call = callFor({ agent, callId, caller });
    if (isVapiControlUrl(controlUrl)) {
      call.controlUrl = controlUrl;
    }
    // A request that comes while a hang-up is out waits for it: if Vapi refuses, the call goes on.
    if (call.hangingUp === 'pending') await call.hangUpSettled;
    if (call.hangingUp === 'done' || call.ended) {
      // The agent hung up: what the caller says before the line drops takes no turn.
      openReply(response, { stream }).end();
      return;
    }
    const { index, words, lastText } = newWords(messages, after, call.heard);
    if (words.length === 0 && call.last?.index === index && lastText !== call.last.lastText && added(lastText, call.last.lastText).length > 0) {
      // The caller's last message grew after its turn went out: the new part is a turn of its
      // own. A stop already acted on is no part of what the caller now asks, so that goes whole.
      words.push(call.last.stop ? lastText : added(lastText, call.last.lastText));
    }
    let dispatch;
    if (words.length > 0) {
      const spoken = words.join('\n');
      call.heard = index;
      if (isStopPhrase(spoken)) {
        call.last = { index, lastText, stop: true };
        stopCall(call, response, stream);
        return;
      }
      const key = `vapi:${callId}:${index}:${createHash('sha256').update(spoken).digest('hex').slice(0, 16)}`;
      const userMessage = call.introduced ? spoken : `${callNote({ caller, greeting: agent.firstMessage, summary: Boolean(agent.summaryTo) })}\n\n${spoken}`;
      call.introduced = true;
      dispatch = { key, userMessage };
      call.last = { index, lastText, ...dispatch };
      call.turns += 1;
    } else if (call.last && call.last.index === index) {
      if (call.last.stop) {
        stopCall(call, response, stream);
        return;
      }
      // The same request again: its turn is live or done, and the gateway says which.
      dispatch = call.last;
    } else {
      const hold = holdLine(call, response, stream, { waits: false });
      release(call, hold);
      return;
    }

    const hold = holdLine(call, response, stream, { received, voiceTurns: recentTurns(messages, after) });
    const stops = call.stops;
    let repeat;
    let session;
    let failure;
    call.inFlight += 1;
    try {
      session = await gateway.dispatch({
        sessionId: call.sessionId,
        agentId: agent.id,
        userMessage: dispatch.userMessage,
        metadata: { channel: 'vapi', call: callId, senderTrust: 'user', conversation: { kind: 'direct' } },
        idempotencyKey: dispatch.key,
        onRepeat: (kind) => {
          repeat = kind;
        },
        onAbsorbed: () => {},
      });
    } catch (error) {
      failure = error;
    } finally {
      call.inFlight -= 1;
    }
    // A finished repeat reads its turn's outcome from the session, a failure too.
    const turnFailure = failure === undefined ? turnFailureFor(session, dispatch.key) : undefined;
    const failed = failure !== undefined || turnFailure !== undefined;
    const stopping = failure?.name === 'GatewayStoppingError';
    // Whether this request tells the caller the turn failed. Every request one turn settles
    // resolves together with the same outcome: a live repeat of it, and caller words it took in
    // while it ran. So the failure is told per turn, by the first of them to answer: a failed
    // turn by its key, a thrown one by the error they all got. A finished repeat is a new
    // request to answer. The caller hears only a short apology, so the reason goes to the log, once.
    const failedTurn = failure === undefined ? turnKeyFor(session, dispatch.key) : typeof failure === 'object' && failure !== null ? failure : dispatch.key;
    const tellsFailure = () => {
      if (repeat !== 'finished' && call.toldFailure === failedTurn) return false;
      call.toldFailure = failedTurn;
      if (!stopping && repeat !== 'finished') warn(`vapi: a turn on call ${callId} to ${agent.id} failed: ${describe(failure ?? turnFailure)}`);
      return true;
    };
    if (call.hold !== hold) {
      // Handed off, talked over, or taken by a newer request: not this one's to
      // answer. A caller told it would hear back hears a failure too, unless
      // they stopped it.
      if (hold.handedOff && failed && call.stops === stops && tellsFailure()) {
        deliver(call, [TURN_FAILED]);
        if (!call.hold) sayLater(call);
      }
      return;
    }
    deliver(call, call.speech.flush());
    if (failed) {
      if (tellsFailure()) hold.reply.write(stopping ? (failure.restarting === true ? RESTARTING : SHUTTING_DOWN) : TURN_FAILED);
    } else if (repeat === 'finished') {
      const speech = createSpeakable();
      const reply = turnReplyFor(session, dispatch.key);
      for (const sentence of [...speech.push(reply ?? ''), ...speech.flush()]) sayTo(hold, sentence);
    }
    release(call, hold, stopping ? 'refused by the stopping daemon' : failed ? 'failed' : 'done');
  };

  /** A turn on a call's session ended: what it still held is said, or let go after an interruption. */
  const turnEnded = (call) => {
    deliver(call, call.speech.flush());
    call.streamed = false;
    if (call.dropping) {
      call.dropping = false;
      call.owed = [];
      return;
    }
    if (!call.hold) {
      sayLater(call);
    }
  };

  const denyApproval = (event) => {
    const fromCall = event.metadata?.channel === 'vapi' || event.delegatedFrom?.metadata?.channel === 'vapi';
    if (!fromCall) return;
    const tool = event.call?.toolName;
    const hint = tool === 'message.send' ? ' To let a call post its summary, list summaryTo\'s channel in the agent\'s approvals.channels.' : '';
    warn(`vapi: ${event.agentId} asked to run ${tool ?? 'a tool'} that needs approval on a call. Nobody can approve on a phone, so it was denied.${hint}`);
    gateway.resolveApproval({ requestId: event.requestId, answer: 'deny', reason: 'undeliverable' });
  };

  const onEvent = (event) => {
    if (stopped || !event) return;
    if (event.type === 'tool.approval-requested') {
      denyApproval(event);
      return;
    }
    const call = typeof event.sessionId === 'string' ? calls.get(event.sessionId) : undefined;
    if (!call) return;
    switch (event.type) {
      case 'provider.delta':
        if (event.delta?.type === 'text') {
          call.streamed = true;
          deliver(call, call.speech.push(event.delta.text));
        } else if (event.delta?.type === 'reset') {
          // A provider abandoned this response: what was said is said, the rest goes.
          call.speech.discard();
          call.streamed = false;
        }
        return;
      case 'provider.response':
        if (!call.streamed) {
          const text = (event.parts ?? []).filter((part) => part?.type === 'text').map((part) => part.text).join('');
          deliver(call, call.speech.push(text));
        }
        deliver(call, call.speech.flush());
        call.streamed = false;
        return;
      case 'tool.called':
        toolStarted(call, event.call);
        return;
      case 'session.completed':
      case 'session.failed':
        turnEnded(call);
        return;
      default:
    }
  };

  /**
   * The agent hangs up the call its session is on: the request holding the
   * line ends with what was said, then the words still owed and the goodbye
   * are said through the control URL, which ends the call after them.
   * Resolves `{ result }`: `hung-up`, `already` (it hung up before), `ended`
   * (no live call on this session) or `failed` with `why`, when the call
   * goes on.
   */
  const hangUp = async ({ sessionId, goodbye }) => {
    const call = stopped ? undefined : calls.get(sessionId);
    if (!call || call.ended) return { result: 'ended' };
    if (call.hangingUp !== undefined) return { result: 'already' };
    // From here nothing new is said on the call: what the turn has left goes out below.
    call.hangingUp = 'pending';
    let settled;
    call.hangUpSettled = new Promise((resolve) => {
      settled = resolve;
    });
    try {
      return await hangUpNow(call, goodbye);
    } finally {
      call.hangUpSettled = undefined;
      settled();
    }
  };

  /** hangUp's work, once the call is marked as hanging up. */
  const hangUpNow = async (call, goodbye) => {
    let left = call.speech.flush();
    if (call.hold) {
      for (const sentence of left) sayTo(call.hold, sentence);
      release(call, call.hold, 'hung up');
      left = [];
    } else if (call.dropping) {
      left = [];
    }
    // Owed words already on their way go first.
    await call.sayingNow;
    if (call.ended) return { result: 'ended' };
    const owed = [...call.owed, ...left];
    call.owed = [];
    const why = await sayOnCall({ fetch, controlUrl: call.controlUrl, publicKey: call.agent.secrets.publicKey, content: [...owed, goodbye].join(' '), endCall: true });
    if (why !== undefined) {
      call.hangingUp = undefined;
      call.owed = [...owed, ...call.owed];
      warn(`vapi: call ${call.callId} to ${call.agent.id}: the agent asked to hang up, but the call could not be ended (${why}). It goes on.`);
      return { result: 'failed', why };
    }
    call.hangingUp = 'done';
    log(`vapi: call ${call.callId} to ${call.agent.id}: the agent hung up.`);
    return { result: 'hung-up' };
  };

  /**
   * The call is over: forget it, and say nothing more on it. Returns how many
   * caller turns this process dispatched for it, or undefined when it never
   * saw the call (a restart since, or nothing got past the checks).
   */
  const end = ({ agent, callId }) => {
    const sessionId = sessionIdFor(agent.id, callId);
    const call = calls.get(sessionId);
    if (!call) return undefined;
    call.ended = true;
    call.owed = [];
    call.speech.discard();
    if (call.hold) release(call, call.hold, 'cut off by the call ending');
    calls.delete(sessionId);
    return { turns: call.turns };
  };

  return {
    turn,
    onEvent,
    hangUp,
    end,
    async stop() {
      stopped = true;
      for (const call of calls.values()) {
        if (call.hold) release(call, call.hold, 'cut off by the daemon stopping');
      }
      await Promise.allSettled([...saying]);
    },
  };
};
