/**
 * Turning an agent's markdown into text messages. iMessage shows no
 * markdown, so emphasis markers are dropped, a link keeps its URL beside
 * its words, headings become plain lines, and a fenced code block is
 * indented instead of fenced. `formattedTextsOf` keeps the emphasis as
 * iMessage formatting instead: bold, italic and strikethrough ranges over
 * the same plain text.
 */

const FENCE = /^\s*(```|~~~)/;

/**
 * While emphasis is kept, each run of it is marked in the text by a pair of
 * private-use characters, taken out again by `unmark`. Text that already
 * holds one goes out plain.
 */
const MARKS = {
  bold: ['\ue000', '\ue001'],
  italic: ['\ue002', '\ue003'],
  strikethrough: ['\ue004', '\ue005'],
};
const MARK = /[\ue000-\ue005]/;
const NO_MARKS = { bold: ['', ''], italic: ['', ''], strikethrough: ['', ''] };

/**
 * Code spans and web addresses are set aside behind a placeholder before
 * emphasis is read, and put back after, so a character in one is never taken
 * as formatting: `__init__` stays `__init__`, and an address with `__` or a
 * `*…*` pair in it stays the address it was. A line that already holds a
 * placeholder character is converted without setting anything aside.
 *
 * To the emphasis rules a placeholder looks like what it stands for: a code
 * span like the punctuation its backticks are, and a bare address like the
 * word it starts with (`h`), so `_prefix_https://…` stays as written, as it
 * did before. (What follows an address is never a marker that could open
 * emphasis: a marker right after one is part of it or closes a run.)
 */
const KEPT = /[\ue010-\ue012]/;
const KEPT_AT = /[\ue010\ue012](\d+)\ue011/g;

/**
 * A bare address: the characters an address can hold (RFC 3986), so it
 * ends at a space, an angle bracket, a code span set aside, or anything
 * else no address holds, like an em dash. An emphasis marker right before
 * one doesn't hide it, as `\b` would.
 */
const ADDRESS = /(?<![A-Za-z0-9])https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/gi;

/** How many runs of exactly `run` (`**`, `_`, ...) `text` holds. */
const runsOf = (text, run) => [...text.matchAll(/([*_~])\1*/g)].filter((found) => found[0] === run).length;

/**
 * Where an address that `ADDRESS` matched at the end of `before` ends.
 * Trailing punctuation isn't part of it, nor is a closing parenthesis with
 * no opening one in the address. A trailing run of `*`, `_` or `~` closes
 * emphasis opened before the address when `before` leaves a run of those
 * markers open (an odd count of it), and is part of the address otherwise,
 * as in `https://x.dev/__data__.`
 */
const addressEnd = (candidate, before) => {
  let end = candidate.length;
  // Each run left open before the address is closed at most once.
  const closed = new Set();
  while (end > 0) {
    const last = candidate[end - 1];
    if ('*_~'.includes(last)) {
      // As many markers as close a run left open before; an address can
      // end in one more (`https://x.dev/a_` in `__…__`).
      const run = /([*_~])\1*$/.exec(candidate.slice(0, end))[0];
      const closing = [...run].map((_c, index) => run.slice(index))
        .find((closer) => !closed.has(closer) && runsOf(before, closer) % 2 === 1);
      if (closing !== undefined) {
        closed.add(closing);
        end -= closing.length;
        continue;
      }
      break;
    }
    if ('?!.,:;\'"'.includes(last)) {
      end -= 1;
      continue;
    }
    if (last === ')') {
      const kept = candidate.slice(0, end);
      if (kept.split(')').length > kept.split('(').length) {
        end -= 1;
        continue;
      }
    }
    break;
  }
  return end;
};

// The italic rules look at the characters around a marker. A mark left by
// bold before them is looked through, so marking never changes the text.
const inline = (line, marks = NO_MARKS) => {
  const setAside = !KEPT.test(line);
  const kept = [];
  const keep = (text, word = false) => (setAside ? `${word ? '\ue012' : '\ue010'}${kept.push(text) - 1}\ue011` : text);
  let text = setAside ? line.replace(/`([^`\n]+)`/g, (_m, code) => keep(code)) : line;
  text = text
    // [words](url) -> words (url); a bare autolink keeps its URL. Either
    // address is set aside whole: its end is written, not guessed.
    .replace(/!?\[([^\]]*)\]\((\S+?)(?:\s+"[^"]*")?\)/g, (_m, words, url) => (words && words !== url ? `${words} (${keep(url)})` : keep(url)))
    .replace(/<(https?:\/\/[^>\s]+)>/g, (_m, url) => keep(url));
  if (setAside) {
    // In order, so what comes before each address has the ones before it set aside.
    let done = '';
    let from = 0;
    for (const found of text.matchAll(ADDRESS)) {
      const before = done + text.slice(from, found.index);
      const end = addressEnd(found[0], before);
      done = `${before}${keep(found[0].slice(0, end), true)}${found[0].slice(end)}`;
      from = found.index + found[0].length;
    }
    text = done + text.slice(from);
  }
  text = text
    // Bold and italics, either marker; never inside a word for _.
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, (_m, _marker, words) => `${marks.bold[0]}${words}${marks.bold[1]}`)
    .replace(/(?<![\w*][\ue000-\ue005]*)\*(?=\S)([^*\n]*?\S)\*(?![\ue000-\ue005]*[\w\ue012])/g, (_m, words) => `${marks.italic[0]}${words}${marks.italic[1]}`)
    .replace(/(?<!\w[\ue000-\ue005]*)_(?=\S)([^_\n]*?\S)_(?![\ue000-\ue005]*[\w\ue012])/g, (_m, words) => `${marks.italic[0]}${words}${marks.italic[1]}`)
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, (_m, words) => `${marks.strikethrough[0]}${words}${marks.strikethrough[1]}`);
  // A link's address can hold a code span set aside before it.
  const restore = (from) => from.replace(KEPT_AT, (_m, index) => restore(kept[Number(index)]));
  return setAside ? restore(text) : text.replace(/`([^`\n]+)`/g, '$1');
};

/**
 * Markdown as plain text. With `marks`, emphasis stays marked (`MARKS`) and
 * a heading, which has no size in a text, is marked bold.
 */
export const toPlainText = (markdown, { marks = false } = {}) => {
  const out = [];
  let inCode = false;
  for (const line of String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    if (FENCE.test(line)) {
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      out.push(line.length > 0 ? `    ${line}` : '');
      continue;
    }
    const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      const words = inline(heading[1], marks ? MARKS : NO_MARKS);
      // Never a mark around nothing: an empty heading stays an empty line.
      out.push(marks && /[^\s\ue000-\ue005]/.test(words) ? `${MARKS.bold[0]}${words}${MARKS.bold[1]}` : words);
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push('');
      continue;
    }
    out.push(inline(line.replace(/^(\s*)[*+]\s+/, '$1- '), marks ? MARKS : NO_MARKS));
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
};

/** Longest single message; a longer reply goes as several, split at paragraphs, then lines, then words. */
export const MESSAGE_LIMIT = 4000;

export const splitMessages = (text, limit = MESSAGE_LIMIT) => {
  const pieces = [];
  let rest = String(text ?? '').trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit + 1);
    let cut = window.lastIndexOf('\n\n');
    if (cut < limit / 2) {
      cut = window.lastIndexOf('\n');
    }
    if (cut < limit / 2) {
      cut = window.lastIndexOf(' ');
    }
    if (cut < limit / 2) {
      cut = limit;
      // Never split a surrogate pair.
      const code = rest.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        cut -= 1;
      }
    }
    pieces.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length > 0) {
    pieces.push(rest);
  }
  return pieces;
};

/** The most texts one thing the agent says goes out as; past it, the rest joins the last one. */
export const BUBBLE_LIMIT = 6;

const LIST_ITEM = /^\s{0,3}(?:[-*+]|\d{1,9}[.)])\s+/;
const HEADING_ONLY = /^\s{0,3}#{1,6}\s+[^\n]*$/;

/** Markdown cut at blank lines, except inside a fenced code block. */
const blocksOf = (markdown) => {
  const blocks = [];
  let current = [];
  let inCode = false;
  for (const line of String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    if (FENCE.test(line)) {
      inCode = !inCode;
    } else if (!inCode && line.trim().length === 0) {
      if (current.length > 0) {
        blocks.push(current.join('\n'));
        current = [];
      }
      continue;
    }
    current.push(line);
  }
  if (current.length > 0) {
    blocks.push(current.join('\n'));
  }
  return blocks;
};

/**
 * One thing the agent said, as the texts it goes out as: a text per
 * paragraph, the way people text. A list (its items and their indented
 * lines), a code block and a table stay in one text, and a heading or a
 * paragraph ending in a colon goes in the same text as what it introduces.
 * Past `limit` texts, the rest joins the last one, so a long answer
 * doesn't arrive as twenty. Each text is plain (`toPlainText`) and at most
 * `length` long (`splitMessages`); one with nothing left once formatted is
 * dropped.
 */
export const bubblesOf = (markdown, { limit = BUBBLE_LIMIT, length = MESSAGE_LIMIT } = {}) => (
  paragraphTextsOf(markdown, { limit }).flatMap((text) => splitMessages(text, length))
);

/** `bubblesOf` before any text is cut to length; with `marks`, emphasis marked. */
const paragraphTextsOf = (markdown, { limit = BUBBLE_LIMIT, marks = false } = {}) => {
  const groups = [];
  let previous;
  for (const block of blocksOf(markdown)) {
    const list = LIST_ITEM.test(block);
    const joins = previous !== undefined
      && (previous.opens || (list && previous.list) || (previous.list && /^\s/.test(block)));
    if (joins) {
      previous.blocks.push(block);
      previous.list = list || previous.list;
    } else {
      previous = { blocks: [block], list };
      groups.push(previous);
    }
    previous.opens = HEADING_ONLY.test(block) || block.trimEnd().endsWith(':');
  }
  const texts = groups.map((group) => toPlainText(group.blocks.join('\n\n'), { marks }))
    .filter((text) => (marks ? text.replace(/[\ue000-\ue005]/g, '') : text).length > 0);
  return texts.length > limit ? [...texts.slice(0, limit - 1), texts.slice(limit - 1).join('\n\n')] : texts;
};

/**
 * Marked text (`MARKS`) as its plain text and the formatting ranges the
 * marks made, in UTF-16 code units, sorted by where they start. A run of a
 * kind inside another of the same kind (bold words in a heading) is part of
 * the outer one, which ends at its own closing mark. A closing mark with no
 * run open is dropped.
 */
const unmark = (marked) => {
  const kinds = Object.entries(MARKS);
  // type -> { start, depth } of the outermost run of that type now open.
  const open = new Map();
  const ranges = [];
  let text = '';
  for (const char of marked) {
    const kind = kinds.find(([, pair]) => pair.includes(char));
    if (!kind) {
      text += char;
      continue;
    }
    const [type, [opener]] = kind;
    const run = open.get(type);
    if (char === opener) {
      if (run) {
        run.depth += 1;
      } else {
        open.set(type, { start: text.length, depth: 1 });
      }
    } else if (run) {
      run.depth -= 1;
      if (run.depth === 0) {
        open.delete(type);
        if (text.length > run.start) {
          ranges.push({ type, start: run.start, length: text.length - run.start });
        }
      }
    }
  }
  return { text, ranges: ranges.sort((a, b) => a.start - b.start) };
};

/**
 * What the agent wrote, as the texts it goes out as, each with the emphasis
 * it had as Photon's `formatting`: bold, italic and strikethrough ranges, in
 * UTF-16 code units into that text, the way Photon counts them. The texts
 * are exactly what `bubblesOf` (with `bubbles`) or `toPlainText` and
 * `splitMessages` make; a run cut across two texts is formatted in each.
 * Phones before iOS 18 show the text without it.
 */
export const formattedTextsOf = (markdown, { bubbles = false, limit = BUBBLE_LIMIT, length = MESSAGE_LIMIT } = {}) => {
  const source = String(markdown ?? '');
  const marks = !MARK.test(source);
  const sources = bubbles ? paragraphTextsOf(source, { limit, marks }) : [toPlainText(source, { marks })];
  return sources.flatMap((marked) => {
    const { text, ranges } = marks ? unmark(marked) : { text: marked, ranges: [] };
    let from = 0;
    return splitMessages(text, length).map((piece) => {
      // Each piece is the plain text's next words; only spaces between them were dropped.
      const start = text.indexOf(piece, from);
      const end = start + piece.length;
      from = end;
      const formatting = ranges
        .filter((range) => range.start < end && range.start + range.length > start)
        .map((range) => {
          const first = Math.max(range.start, start);
          return { type: range.type, start: first - start, length: Math.min(range.start + range.length, end) - first };
        });
      return { text: piece, formatting };
    });
  });
};

/** Whether `text` holds a web link, for Messages to preview. */
export const hasLink = (text) => /\bhttps?:\/\/[^\s/$.?#][^\s]*/i.test(String(text ?? ''));

/** Whether `value` is one emoji, as one character a person sees, keycaps (1️⃣, #️⃣) included. */
export const isOneEmoji = (value) => {
  if (typeof value !== 'string' || value.length === 0) {
    return false;
  }
  const graphemes = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(value)];
  return graphemes.length === 1 && /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3/u.test(value);
};
