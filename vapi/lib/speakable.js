/**
 * The agent's reply, made fit to be said aloud, as it streams.
 *
 * The call's first message asks the agent for plain spoken sentences, and
 * this is the net under that: markdown marks go, a link is said by its text
 * (a bare address as "a link"), list items and headings become sentences,
 * a code block is left out with one short note, and a key like ABC-123 is
 * said without its hyphen. Nothing is invented: every word kept is the
 * agent's, in its order.
 *
 * Text comes out a sentence at a time, as soon as one ends (or its line
 * does), so Vapi can start speaking before the reply is finished. `flush`
 * says what is left at the end of a model response; `discard` drops it,
 * for a response the provider abandoned.
 */

export const LINK = 'a link';
export const CODE_NOTE = "I've left out some code here.";

/** Long enough to tell any line-start mark: `###### ` is the longest. */
const MARK_WINDOW = 8;
/** A line held longer than this without ending is said anyway. */
const HOLD_LIMIT = 2000;

const FENCE = /^\s*(```|~~~)/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const LINE_MARK = /^[ \t]*(?:#{1,6}\s+|[-*+]\s+|\d{1,3}[.)]\s+|>\s?)/;
const SENTENCE_END = /[.!?…]+["'”’)\]]*\s+/g;
const URL = /https?:\/\/[^\s<>]+?(?=[.,!?;:)\]]*(?:\s|$))/g;
/** Capitals, a hyphen, digits: a card key (ABC-123) or a name like GPT-4 or COVID-19. */
const KEY = /\b([A-Z]{2,})-(\d+)\b/g;

/** A key as a voice should say it: "ABC 123", where the hyphen would be read out as "minus". */
export const spokenKeys = (text) => text.replace(KEY, '$1 $2');

/** Whether `text` ends with something a voice pauses on. */
const ended = (text) => /[.!?…:;,]["'”’)\]]*$/.test(text);

/** Inline markdown out, words kept. */
export const plain = (text) => text
  .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  .replace(/<https?:\/\/[^|>\s]+\|([^>]+)>/g, '$1')
  .replace(/<https?:\/\/[^>\s]+>/g, LINK)
  .replace(URL, LINK)
  .replace(/(\*\*|__)(\S(?:.*?\S)?)\1/g, '$2')
  .replace(/~~(\S(?:.*?\S)?)~~/g, '$1')
  .replace(/(^|[^\w*])\*(\S(?:[^*]*?\S)?)\*(?![\w*])/g, '$1$2')
  .replace(/(^|[^\w])_(\S(?:[^_]*?\S)?)_(?!\w)/g, '$1$2')
  .replace(/`([^`]*)`/g, '$1')
  .replace(/(^|\s):[a-z0-9_+-]+:(?=\s|$)/g, '$1')
  .replace(KEY, '$1 $2')
  .replace(/\s+/g, ' ')
  .trim();

/** Whether `text` stops inside a link, code span or emphasis, where a split would break it. */
const unfinished = (text) => {
  const opens = (text.match(/\[/g) ?? []).length;
  const closes = (text.match(/\]/g) ?? []).length;
  if (opens > closes || /\]\([^)]*$/.test(text)) {
    return true;
  }
  return (text.match(/`/g) ?? []).length % 2 === 1 || (text.match(/\*\*/g) ?? []).length % 2 === 1;
};

export const createSpeakable = () => {
  let buffer = '';
  let inCode = false;
  let lineStart = true;

  /** One piece of a line, spoken: a table row's cells joined, a list item or heading ended. */
  const said = (raw, { lineEnds }) => {
    let text = raw;
    if (/^\s*\|/.test(text)) {
      text = text.split('|').map((cell) => cell.trim()).filter(Boolean).join(', ');
    }
    text = plain(text);
    if (text.length === 0) {
      return undefined;
    }
    return lineEnds && !ended(text) ? `${text}.` : text;
  };

  /** Reads the start of a line once enough of it is here: false while it isn't yet. */
  const takeLineStart = (out) => {
    const newline = buffer.indexOf('\n');
    if (newline < 0 && buffer.length < MARK_WINDOW) {
      return false;
    }
    const line = newline < 0 ? buffer : buffer.slice(0, newline);
    if (FENCE.test(line)) {
      if (newline < 0) {
        return false;
      }
      out.push(CODE_NOTE);
      inCode = true;
      buffer = buffer.slice(newline + 1);
      return true;
    }
    if (newline >= 0 && (RULE.test(line) || TABLE_RULE.test(line))) {
      buffer = buffer.slice(newline + 1);
      return true;
    }
    const mark = LINE_MARK.exec(buffer);
    if (mark) {
      buffer = buffer.slice(mark[0].length);
    }
    lineStart = false;
    return true;
  };

  /** Skips a code block's lines until its closing fence: false while the next line isn't here. */
  const skipCode = () => {
    const newline = buffer.indexOf('\n');
    if (newline < 0) {
      // Held only as far as a closing fence could reach.
      if (!FENCE.test(buffer) && buffer.length > MARK_WINDOW) {
        buffer = '';
      }
      return false;
    }
    if (FENCE.test(buffer.slice(0, newline))) {
      inCode = false;
      lineStart = true;
    }
    buffer = buffer.slice(newline + 1);
    return true;
  };

  /** Says the line's next sentence, or its end: false while neither is here. */
  const takeSentence = (out) => {
    const newline = buffer.indexOf('\n');
    const window = newline < 0 ? buffer : buffer.slice(0, newline);
    SENTENCE_END.lastIndex = 0;
    let match;
    while ((match = SENTENCE_END.exec(window)) !== null) {
      const end = match.index + match[0].trimEnd().length;
      if (!unfinished(window.slice(0, end))) {
        const piece = said(window.slice(0, end), { lineEnds: false });
        if (piece) out.push(piece);
        buffer = buffer.slice(match.index + match[0].length);
        return true;
      }
    }
    if (newline >= 0) {
      const piece = said(window, { lineEnds: true });
      if (piece) out.push(piece);
      buffer = buffer.slice(newline + 1);
      lineStart = true;
      return true;
    }
    if (buffer.length > HOLD_LIMIT) {
      const piece = said(buffer, { lineEnds: false });
      if (piece) out.push(piece);
      buffer = '';
      return true;
    }
    return false;
  };

  const drain = () => {
    const out = [];
    let moved = true;
    while (moved && buffer.length > 0) {
      if (inCode) {
        moved = skipCode();
      } else if (lineStart) {
        moved = takeLineStart(out);
      } else {
        moved = takeSentence(out);
      }
    }
    return out;
  };

  const reset = () => {
    buffer = '';
    inCode = false;
    lineStart = true;
  };

  return {
    /** Takes more of the reply; returns the sentences now ready to say. */
    push(text) {
      if (typeof text !== 'string' || text.length === 0) {
        return [];
      }
      buffer += text;
      return drain();
    },
    /** The end of a model response: everything held, said. */
    flush() {
      const out = drain();
      if (!inCode && buffer.length > 0) {
        if (lineStart) {
          const mark = LINE_MARK.exec(buffer);
          if (mark) buffer = buffer.slice(mark[0].length);
        }
        if (!(FENCE.test(buffer) || RULE.test(buffer) || TABLE_RULE.test(buffer))) {
          const piece = said(buffer, { lineEnds: true });
          if (piece) out.push(piece);
        } else if (FENCE.test(buffer)) {
          out.push(CODE_NOTE);
        }
      }
      reset();
      return out;
    },
    /** Drops what is held: the provider abandoned this response. */
    discard() {
      reset();
    },
  };
};
