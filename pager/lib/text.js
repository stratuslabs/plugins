/**
 * Text for a 200x200 e-paper screen whose fonts cover printable ASCII only.
 *
 * Every string the plugin sends a device goes through `toAscii`: names,
 * transcripts, screen text, alerts and approval prompts. Speech is the one
 * exception: text-to-speech gets the reply with its markdown taken out and
 * nothing else changed (`speakable`).
 */

/** Characters NFKD leaves whole that still have a plain ASCII spelling. */
const SPELLED = new Map([
  ['ß', 'ss'], ['ẞ', 'SS'], ['æ', 'ae'], ['Æ', 'AE'], ['œ', 'oe'], ['Œ', 'OE'],
  ['ø', 'o'], ['Ø', 'O'], ['ł', 'l'], ['Ł', 'L'], ['đ', 'd'], ['Đ', 'D'],
  ['þ', 'th'], ['Þ', 'Th'], ['ð', 'd'], ['Ð', 'D'], ['ı', 'i'],
  ['‘', "'"], ['’', "'"], ['‚', "'"], ['‛', "'"], ['′', "'"], ['ʼ', "'"],
  ['“', '"'], ['”', '"'], ['„', '"'], ['‟', '"'], ['″', '"'], ['«', '"'], ['»', '"'],
  ['‐', '-'], ['‑', '-'], ['‒', '-'], ['–', '-'], ['—', '-'], ['―', '-'], ['−', '-'],
  ['…', '...'], ['•', '-'], ['·', '-'], ['×', 'x'], ['÷', '/'], ['→', '->'], ['←', '<-'],
  ['€', 'EUR'], ['£', 'GBP'], ['¥', 'JPY'], ['©', '(c)'], ['®', '(R)'], ['™', '(TM)'], ['°', ' deg'],
]);

/**
 * Printable ASCII only: curly quotes straightened, dashes made hyphens, `…`
 * spelled `...`, accents stripped (`é` is `e`), and anything left outside
 * ASCII (emoji included) dropped. Any run of whitespace, line breaks too,
 * becomes one space, since the device draws no other control character.
 */
export const toAscii = (text) => {
  let out = '';
  for (const char of String(text ?? '')) {
    const spelled = SPELLED.get(char);
    if (spelled !== undefined) {
      out += spelled;
      continue;
    }
    // Decomposed, an accented letter is its base letter and marks; the
    // marks are outside ASCII and fall away below.
    out += char.normalize('NFKD');
  }
  return out
    .replace(/\s+/g, ' ')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/ {2,}/g, ' ')
    .trim();
};

const FENCE = /^\s*(```|~~~)/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const LINE_MARK = /^[ \t]*(?:#{1,6}\s+|[-*+]\s+|\d{1,3}[.)]\s+|>\s?)+/;

/** Inline markdown out, the words kept: a link reads as its text. */
const inline = (text) => text
  .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  .replace(/<(https?:\/\/[^|>\s]+)\|([^>]+)>/g, '$2')
  .replace(/<(https?:\/\/[^>\s]+)>/g, '$1')
  .replace(/(\*\*|__)(\S(?:.*?\S)?)\1/g, '$2')
  .replace(/~~(\S(?:.*?\S)?)~~/g, '$1')
  .replace(/(^|[^\w*])\*(\S(?:[^*]*?\S)?)\*(?![\w*])/g, '$1$2')
  .replace(/(^|[^\w])_(\S(?:[^_]*?\S)?)_(?!\w)/g, '$1$2')
  .replace(/`([^`]*)`/g, '$1')
  .replace(/(^|\s):[a-z0-9_+-]+:(?=\s|$)/g, '$1');

/**
 * Markdown taken out of a reply, line by line: headings, list marks, quote
 * marks, rules and table borders go, a table row reads as its cells, and a
 * code block keeps its lines without the fences. Line breaks stay; the
 * screen shaper collapses them, and a voice pauses on them.
 */
export const stripMarkdown = (text) => {
  const lines = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    if (FENCE.test(raw) || RULE.test(raw) || TABLE_RULE.test(raw)) {
      continue;
    }
    let line = raw.replace(LINE_MARK, '');
    if (/^\s*\|/.test(line)) {
      line = line.split('|').map((cell) => cell.trim()).filter(Boolean).join(', ');
    }
    line = inline(line).trim();
    if (line.length > 0) {
      lines.push(line);
    }
  }
  return lines.join('\n');
};

/**
 * What a voice says: the reply without markdown, lines ended so a voice
 * pauses between them. Nothing else changes; accents and symbols are the
 * speech engine's to read.
 */
export const speakable = (text) => stripMarkdown(text)
  .split('\n')
  .map((line) => (/[.!?:;,]["')\]]*$/.test(line) ? line : `${line}.`))
  .join(' ');

/**
 * At most `limit` characters of ASCII text, cut at a sentence end when one
 * falls in the back half of the room, else at a word, with `...` added when
 * anything was cut. A single word longer than the room is cut mid-word.
 */
export const clip = (text, limit) => {
  const flat = toAscii(text);
  if (flat.length <= limit) {
    return flat;
  }
  if (limit <= 3) {
    return '.'.repeat(Math.max(0, limit));
  }
  const room = limit - 3;
  const head = flat.slice(0, room + 1);
  let cut = -1;
  const sentence = /[.!?]["')\]]*(?=\s)/g;
  let match;
  while ((match = sentence.exec(head)) !== null) {
    const end = match.index + match[0].length;
    if (end <= room) {
      cut = end;
    }
  }
  if (cut < room / 2) {
    const space = head.lastIndexOf(' ');
    cut = space > 0 ? space : room;
  }
  const kept = flat.slice(0, cut).replace(/[\s.,;:]+$/, '');
  return `${kept}...`;
};

/** A reply as the screen shows it: no markdown, ASCII, at most 140 characters. */
/**
 * A transcript without the non-speech markers speech-to-text writes for
 * silence and noise: whisper's `[BLANK_AUDIO]`, `[ Silence ]` or `[MUSIC]`
 * anywhere, and `(wind blowing)`-style notes when nothing else was heard.
 * What's left is trimmed, so a turn of pure silence comes out empty.
 */
export const spokenWords = (transcript) => {
  const words = String(transcript ?? '').replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
  return /^(\([^)]*\)\s*)*$/.test(words) ? '' : words;
};

export const SCREEN_LIMIT = 140;
export const screenText = (reply, limit = SCREEN_LIMIT) => clip(stripMarkdown(reply), limit);
