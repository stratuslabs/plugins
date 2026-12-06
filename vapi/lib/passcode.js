import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * The keypad passcode, checked in code before any caller turn reaches the
 * agent. Caller ID can be spoofed; the code can't be guessed in three tries.
 *
 * With keypad input on, Vapi turns the keys pressed into a user message,
 * `User's Keypad Entry: 1234`, and sends the conversation to the custom LLM
 * like any other turn. The gate answers those turns itself: it asks for
 * the code, says when it's wrong, and after MAX_MISSES caller turns without
 * it, hangs up. Talking instead of entering the code counts as a miss, so
 * nobody can keep a locked call open.
 *
 * A caller turn is the user messages after the last assistant message. A
 * request is told apart from a resend of the same one by how many user
 * messages it carries and what the turn says, so a resend gets the same
 * answer and is not counted twice. The gate never hands the entry on: once through, the call's turns
 * start after the message that carried the code (`after`).
 */

export const MAX_MISSES = 3;
export const CALL_LIMIT = 200;

const ENTRY = /^User's Keypad Entry: ?([0-9]+)\s*$/gm;

const textOf = (content) => {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('\n');
  }
  return '';
};

/** The keypad entries in these messages, in order. User messages only. */
export const keypadEntries = (messages) => messages
  .filter((message) => message?.role === 'user')
  .flatMap((message) => [...textOf(message.content).matchAll(ENTRY)].map((match) => match[1]));

/** The user messages after the last assistant message. */
const currentTurn = (messages) => {
  let start = 0;
  messages.forEach((message, index) => {
    if (message?.role === 'assistant') {
      start = index + 1;
    }
  });
  return messages.slice(start);
};

/** What identifies a request's turn: a resend has the same one. */
const turnKey = (messages) => {
  const users = messages.filter((message) => message?.role === 'user').length;
  const turn = currentTurn(messages).map((message) => textOf(message?.content));
  return `${users}:${createHash('sha256').update(JSON.stringify(turn)).digest('hex')}`;
};

const same = (a, b) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

export const createPasscodeGate = ({ code, greeting, limit = CALL_LIMIT }) => {
  const calls = new Map(); // callId -> { misses, after?, hungUp, key, result }

  const stateOf = (callId) => {
    let state = calls.get(callId);
    if (!state) {
      state = { misses: 0, hungUp: false };
      calls.set(callId, state);
      if (calls.size > limit) {
        calls.delete(calls.keys().next().value);
      }
    }
    return state;
  };

  const evaluate = (state, messages) => {
    if (state.hungUp) {
      return { kind: 'hangup', text: "That code isn't right. Goodbye." };
    }
    const entries = keypadEntries(currentTurn(messages));
    if (entries.some((entry) => same(entry, code))) {
      state.after = messages.length;
      return { kind: 'accepted', text: greeting ?? "Thanks, you're through." };
    }
    state.misses += 1;
    if (state.misses >= MAX_MISSES) {
      state.hungUp = true;
      return { kind: 'hangup', text: "That code isn't right. Goodbye." };
    }
    return entries.length > 0
      ? { kind: 'speak', text: "That code isn't right. Please try again, then press pound." }
      : { kind: 'speak', text: 'Please enter your passcode on the keypad, then press pound.' };
  };

  return {
    check(callId, messages) {
      const state = stateOf(callId);
      const key = turnKey(messages);
      if (state.after !== undefined && !state.hungUp) {
        if (state.key === key && state.result?.kind === 'accepted') {
          return state.result;
        }
        return { kind: 'through', after: state.after };
      }
      if (state.key === key && state.result) {
        return state.result;
      }
      const result = evaluate(state, messages);
      state.key = key;
      state.result = result;
      return result;
    },
    forget(callId) {
      calls.delete(callId);
    },
  };
};
