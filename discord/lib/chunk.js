/**
 * Splits a reply into messages Discord accepts (2000 characters each). Cuts
 * at line breaks where it can and only mid-line for a line that is longer
 * than a message, and then between words. A cut inside a ``` block closes
 * the fence at the end of one piece and reopens it, with its language, at
 * the start of the next, so every piece renders on its own.
 */
export const DISCORD_LIMIT = 2000;

const FENCE = /^\s*```(\S*)/;
// The most a piece spends on fences: a reopened ``` with a 32-character
// language, its newline, and the closing newline and ```.
const LONGEST_FENCES = 3 + 32 + 1 + 4;

// Spans a cut between words must not land inside, besides inline code: a
// masked link, and the paired markers for bold, underline, strikethrough
// and spoilers. Half of one in each message shows its markup as text (or,
// for a link, two pieces of a link that goes nowhere). A span's inside
// never holds its own opening, so an opening with no close stops at the
// next one instead of reading on: otherwise a line of many unclosed
// openings is read to its end once for each.
const HELD = /\[[^[\]\n]*\]\([^()\s]*\)|(\*\*|__|~~|\|\|)(?=\S)(?:(?!\1)[^\n])*?(?<=\S)\1/g;

/**
 * Inline code in `text`, as [start, end) pairs: a run of backticks opens
 * it and the next run of exactly that length closes it; a run with no such
 * close is plain text. Found from the runs, each paired once, not by a
 * pattern: one that tries every length of a long run at every place in it
 * took seconds over a run of 800 backticks.
 */
const codeSpans = (text) => {
  const runs = Array.from(text.matchAll(/`+/g), (run) => [run.index, run[0].length]);
  const close = new Array(runs.length);
  const later = new Map();
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    close[index] = later.get(runs[index][1]);
    later.set(runs[index][1], index);
  }
  const spans = [];
  for (let index = 0; index < runs.length; index += 1) {
    const end = close[index];
    if (end !== undefined) {
      spans.push([runs[index][0], runs[end][0] + runs[end][1]]);
      index = end;
    }
  }
  return spans;
};

/**
 * Where a line too long for the `room` left is cut between words: just
 * after the last space or tab that fits, so no word arrives in two halves
 * and the pieces still join back to the line. A piece that already holds
 * text takes any such space; a fresh one only a space in the second half
 * of its room, so it isn't sent nearly empty. A space inside a held span is
 * not a break. Spans and the indent are read two messages deep, not to the
 * end: a line of a megabyte would otherwise be rescanned for every piece. Undefined when
 * there is no such space.
 */
const wordBreak = (line, room, fresh, limit) => {
  const held = new Uint8Array(room);
  const window = line.slice(0, limit * 2);
  const spans = [...codeSpans(window), ...Array.from(window.matchAll(HELD), (span) => [span.index, span.index + span[0].length])];
  for (const [start, end] of spans) {
    if (start + 1 < room) {
      held.fill(1, start + 1, Math.min(room, end));
    }
  }
  const words = window.search(/\S/);
  const floor = fresh ? Math.max(words, Math.floor(room / 2)) : words;
  for (let at = room - 1; at > floor; at -= 1) {
    if ((line[at] === ' ' || line[at] === '\t') && held[at] === 0) {
      return at + 1;
    }
  }
  return undefined;
};

// The cut at `room` itself, moved back one so it never leaves half of an
// emoji (a surrogate pair) at the end of one message and half at the start
// of the next. Zero when that leaves nothing.
const hardCut = (line, room) => {
  const code = line.charCodeAt(room - 1);
  return code >= 0xd800 && code <= 0xdbff ? room - 1 : room;
};

// Whether the line's first word, from its first character, would fit in a
// fresh piece; a longer one is cut at a limit wherever it goes.
const firstWordFits = (line, limit) => {
  const end = line.slice(0, limit).search(/\S[ \t]/);
  return end >= 0 && end + 1 <= limit - LONGEST_FENCES;
};

export const chunk = (text, limit = DISCORD_LIMIT) => {
  if (text.length <= limit) {
    return [text];
  }
  const pieces = [];
  let current = [];
  let size = 0;
  let open; // the language of the fence open at the end of `current`, or undefined
  let openedWith; // the fence line the current piece reopened with

  const closing = () => (open !== undefined ? '\n```' : '');
  // A language tag too long to repeat on every piece reopens as a bare
  // fence, so a reopened piece always has room for text.
  const reopening = () => (open.length <= 32 ? '```' + open : '```');
  const flush = () => {
    if (current.length === 0) {
      return;
    }
    // Blank lines alone are not a message Discord will post.
    const body = current.join('\n');
    if (body.trim().length > 0) {
      pieces.push(body + closing());
    }
    current = open !== undefined ? [openedWith = reopening()] : [];
    size = current.length > 0 ? current[0].length : 0;
  };
  // Nothing in the piece yet but the fence it reopened with, if any.
  const fresh = () => current.length === 0 || (current.length === 1 && current[0] === openedWith && open !== undefined);

  // A line goes in whole where it fits, else starts a new piece; a line
  // longer than a piece is cut to what the piece has room for, counted
  // with the fence that piece opens with and the one it closes with.
  for (const whole of text.split('\n')) {
    let line = whole;
    let first = true;
    // A fence line changes what the piece it lands in must close with.
    const fence = FENCE.exec(whole);
    const after = fence ? (open === undefined ? fence[1] : undefined) : open;
    for (;;) {
      const closes = (first ? after : open) !== undefined ? '\n```'.length : 0;
      const free = limit - size - (current.length > 0 ? 1 : 0) - closes;
      // A line no piece holds whole is cut anyway, so it fills this one
      // first, up to the end of a word. Where no word ends in the room
      // left, a first word a fresh piece would hold starts the next piece
      // instead; only a word too long for that is cut at the limit.
      const cut = fresh() || (line.length > limit - LONGEST_FENCES && free > 0);
      const at = line.length <= free || !cut
        ? undefined
        : wordBreak(line, free, fresh(), limit) ?? (fresh() || !firstWordFits(line, limit) ? hardCut(line, free) : undefined);
      const part = line.length <= free ? line : at ? line.slice(0, at) : undefined;
      if (part === undefined) {
        flush();
        continue;
      }
      size += (current.length > 0 ? 1 : 0) + part.length;
      current.push(part);
      line = line.slice(part.length);
      if (first) {
        first = false;
        open = after;
      }
      if (line.length === 0) {
        break;
      }
      flush();
    }
  }
  if (!fresh() && current.join('\n').trim().length > 0) {
    pieces.push(current.join('\n') + closing());
  }
  return pieces;
};
