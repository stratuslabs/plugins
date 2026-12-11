/**
 * Turning an agent's markdown into text messages. iMessage shows no
 * markdown, so emphasis markers are dropped, a link keeps its URL beside
 * its words, headings become plain lines, and a fenced code block is
 * indented instead of fenced.
 */

const FENCE = /^\s*(```|~~~)/;

const inline = (line) => line
  // [words](url) -> words (url); a bare autolink keeps its URL.
  .replace(/!?\[([^\]]*)\]\((\S+?)(?:\s+"[^"]*")?\)/g, (_m, words, url) => (words && words !== url ? `${words} (${url})` : url))
  .replace(/<(https?:\/\/[^>\s]+)>/g, '$1')
  // Bold and italics, either marker; never inside a word for _.
  .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
  .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?!\w)/g, '$1$2')
  .replace(/(^|[^\w])_(?=\S)([^_\n]*?\S)_(?!\w)/g, '$1$2')
  .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1')
  .replace(/`([^`\n]+)`/g, '$1');

export const toPlainText = (markdown) => {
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
      out.push(inline(heading[1]));
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push('');
      continue;
    }
    out.push(inline(line.replace(/^(\s*)[*+]\s+/, '$1- ')));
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
export const bubblesOf = (markdown, { limit = BUBBLE_LIMIT, length = MESSAGE_LIMIT } = {}) => {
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
  const texts = groups.map((group) => toPlainText(group.blocks.join('\n\n'))).filter((text) => text.length > 0);
  const capped = texts.length > limit ? [...texts.slice(0, limit - 1), texts.slice(limit - 1).join('\n\n')] : texts;
  return capped.flatMap((text) => splitMessages(text, length));
};

/** Whether `value` is one emoji, as one character a person sees, keycaps (1️⃣, #️⃣) included. */
export const isOneEmoji = (value) => {
  if (typeof value !== 'string' || value.length === 0) {
    return false;
  }
  const graphemes = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(value)];
  return graphemes.length === 1 && /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3/u.test(value);
};
