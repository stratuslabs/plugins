import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  IMAGE_ATTACHMENT_MAX_BYTES,
  IMAGE_ATTACHMENT_MAX_DIMENSION,
  IMAGE_ATTACHMENTS_MAX_REPLAY_COUNT,
  IMAGE_ATTACHMENTS_MAX_TOTAL_BYTES,
  imageDimensions,
  isImageAttachmentMediaType,
} from '@stratusagent/core';

/**
 * The files a text carries, read for its turn: images the model takes go
 * as images, an iPhone photo in HEIC is made a JPEG first where the host
 * can (macOS `sips`; elsewhere libheif's and libjpeg-turbo's tools), small
 * UTF-8 text files are read into the message,
 * and everything else reaches the turn by name, with why. Each file is
 * described by Photon (`attachment`: its name, type and size) and only
 * then downloaded (`download`), one at a time, under one deadline for the
 * whole text. The rules and wording are plugin-discord's,
 * so an agent reads a file the same way on either channel.
 */

/** The longest one text's downloads may take together. */
export const DOWNLOAD_TIMEOUT_MS = 60_000;

/** The most one text file may weigh to be read into the message, and all of a text's together. */
export const TEXT_ATTACHMENT_MAX_BYTES = 100 * 1024;
export const TEXT_ATTACHMENTS_MAX_TOTAL_BYTES = 200 * 1024;

/** The most a HEIC photo may weigh before it is converted. An iPhone photo is a few MB. */
export const CONVERTIBLE_MAX_BYTES = 25 * 1024 * 1024;

/** A converted photo's longest side, at most: plenty for a model, and well under the byte cap as a JPEG. */
export const CONVERTED_MAX_SIDE = 2048;

/** The longest one conversion may take. */
const CONVERT_TIMEOUT_MS = 30_000;

/** The longest describing a text's files may take, apart from downloading them. */
const LOOKUP_TIMEOUT_MS = 10_000;

/** At most this many unread file names are listed; the rest are counted. */
const MAX_LISTED = 5;

const TEXT_APPLICATION_TYPES = new Set([
  'application/json',
  'application/xml',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'application/javascript',
  'application/x-sh',
  'application/sql',
]);
const TEXT_EXTENSIONS = /\.(md|markdown|txt|text|csv|tsv|json|ya?ml|toml|xml|log|ini|conf)$/i;
const CONVERTIBLE_TYPES = new Set(['image/heic', 'image/heif']);
const CONVERTIBLE_EXTENSIONS = /\.(heic|heif)$/i;

const REASON_TEXT = {
  unsupported: 'not a kind of file that can be read here',
  unconvertible: "an iPhone photo format this host can't convert",
  'not-converted': 'an iPhone photo format converted only for people this agent knows',
  'too-large': 'too large to read here',
  failed: 'could not be downloaded',
  'timed-out': 'not downloaded in time',
  unreadable: 'not readable as text or as an image',
};

/** The file's type without parameters, lowercased; undefined when absent. */
const typeOf = (attachment) => attachment?.mimeType?.split(';')[0]?.trim().toLowerCase() || undefined;

const nameOf = (attachment) => attachment?.fileName || 'an unnamed file';

/**
 * Whether a file is text the model can be handed as it is. HTML is left
 * out (it is what an error page is too). An unhelpful type falls back to
 * the name.
 */
const isTextAttachment = (attachment) => {
  const type = typeOf(attachment);
  if (type === 'text/html') {
    return false;
  }
  if (type !== undefined && (type.startsWith('text/') || TEXT_APPLICATION_TYPES.has(type))) {
    return true;
  }
  return (type === undefined || type === 'application/octet-stream') && TEXT_EXTENSIONS.test(attachment?.fileName ?? '');
};

const isConvertible = (attachment) => {
  const type = typeOf(attachment);
  return CONVERTIBLE_TYPES.has(type) || ((type === undefined || type === 'application/octet-stream') && CONVERTIBLE_EXTENSIONS.test(attachment?.fileName ?? ''));
};

/** `promise`, or the reason `signal` ended first. */
const until = (promise, signal) => new Promise((resolve, reject) => {
  if (signal.aborted) {
    reject(signal.reason ?? new Error('aborted'));
    return;
  }
  const stop = () => reject(signal.reason ?? new Error('aborted'));
  signal.addEventListener('abort', stop, { once: true });
  Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
});

/**
 * Downloads one file, under `signal`; `truncated` says it was bigger than
 * `limit` after all, so it isn't used. Photon's download comes whole, so
 * the size Photon reports is checked before it starts.
 */
const download = async (client, id, signal, limit) => {
  const body = await until(client.download(id, { signal }), signal);
  return body.length > limit ? { body: Buffer.alloc(0), truncated: true } : { body, truncated: false };
};

/**
 * What Photon says of a file a message carries (`{ id, kind }`), as the
 * rules below read it: its name, type and size, and whether it was sent
 * as a sticker.
 */
const describe = async (client, attachment, signal) => {
  const info = await until(client.attachment(attachment.id), signal);
  return {
    id: attachment.id,
    fileName: typeof info?.filename === 'string' ? info.filename : undefined,
    mimeType: typeof info?.contentType === 'string' ? info.contentType : undefined,
    totalBytes: typeof info?.sizeBytes === 'number' ? info.sizeBytes : undefined,
    isSticker: attachment.kind === 'sticker',
  };
};

const run = promisify(execFile);

/**
 * A HEIC photo as a JPEG, through macOS `sips`, at most
 * `CONVERTED_MAX_SIDE` pixels a side and never enlarged. The photo is
 * written to a private temporary directory that is removed afterwards.
 */
export const sipsConvert = async (bytes, { signal } = {}) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'photon-'));
  try {
    const input = path.join(dir, 'photo.heic');
    const output = path.join(dir, 'photo.jpg');
    await writeFile(input, bytes, { mode: 0o600 });
    const options = { signal, timeout: CONVERT_TIMEOUT_MS };
    const { stdout } = await run('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', input], options);
    const width = Number(/pixelWidth:\s*(\d+)/.exec(stdout)?.[1]);
    const height = Number(/pixelHeight:\s*(\d+)/.exec(stdout)?.[1]);
    if (!(width > 0) || !(height > 0)) {
      throw new Error('sips could not read the photo');
    }
    const resize = Math.max(width, height) > CONVERTED_MAX_SIDE ? ['-Z', String(CONVERTED_MAX_SIDE)] : [];
    await run('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '85', ...resize, input, '--out', output], options);
    return await readFile(output);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/**
 * The JPEG `heif-convert` wrote of the photo's primary image. Of a file of
 * several images it writes one each, numbered from 1 in the order
 * `heif-info` lists them, and `heif-info` marks the primary one.
 */
const primaryDecoded = async (tools, input, decoded, options) => {
  try {
    return { file: decoded, bytes: await readFile(decoded) };
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw error;
    }
  }
  const { stdout } = await run(tools.heifInfo, [input], options);
  const images = stdout.split('\n').filter((line) => line.startsWith('image: '));
  const primary = images.findIndex((line) => line.trimEnd().endsWith(', primary'));
  const file = decoded.replace(/\.jpg$/, `-${primary >= 0 ? primary + 1 : 1}.jpg`);
  return { file, bytes: await readFile(file) };
};

/**
 * A HEIC photo as a JPEG on a host without `sips`: libheif's
 * `heif-convert` decodes it to a JPEG (the primary image, when the file
 * holds several, found with `heif-info`), and one longer than
 * `CONVERTED_MAX_SIDE` is shrunk by libjpeg-turbo's `djpeg`, by the largest
 * eighth that fits (never enlarged), then encoded again by `cjpeg`. `tools`
 * holds the paths of the four. The photo is written to a private
 * temporary directory that is removed afterwards.
 */
export const heifConvert = (tools) => async (bytes, { signal } = {}) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'photon-'));
  try {
    const input = path.join(dir, 'photo.heic');
    const written = path.join(dir, 'decoded.jpg');
    const scaled = path.join(dir, 'scaled.ppm');
    const output = path.join(dir, 'photo.jpg');
    await writeFile(input, bytes, { mode: 0o600 });
    const options = { signal, timeout: CONVERT_TIMEOUT_MS };
    await run(tools.heifConvert, ['-q', '90', input, written], options);
    const { file: decoded, bytes: jpeg } = await primaryDecoded(tools, input, written, options);
    const dimensions = imageDimensions(jpeg, 'image/jpeg');
    if (dimensions === undefined) {
      throw new Error('heif-convert did not write a JPEG');
    }
    const longest = Math.max(dimensions.width, dimensions.height);
    if (longest <= CONVERTED_MAX_SIDE) {
      return jpeg;
    }
    const eighths = Math.max(1, Math.floor((8 * CONVERTED_MAX_SIDE) / longest));
    await run(tools.djpeg, ['-scale', `${eighths}/8`, '-outfile', scaled, decoded], options);
    await run(tools.cjpeg, ['-quality', '85', '-outfile', output, scaled], options);
    return await readFile(output);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** The path of the executable file `name` on `searchPath` (the PATH), or undefined. */
export const findOnPath = (name, searchPath = process.env.PATH ?? '') => {
  for (const dir of searchPath.split(path.delimiter)) {
    if (dir.length === 0) {
      continue;
    }
    const candidate = path.join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Not here.
    }
  }
  return undefined;
};

/**
 * How a host makes a HEIC photo a JPEG: `sips` on macOS; elsewhere
 * `heif-convert`, `heif-info`, `djpeg` and `cjpeg` when all four are
 * installed (Debian and Ubuntu: libheif-examples and libjpeg-turbo-progs);
 * otherwise nothing, and such a photo is named.
 */
export const converterFor = ({ platform = process.platform, find = findOnPath } = {}) => {
  if (platform === 'darwin') {
    return sipsConvert;
  }
  const tools = { heifConvert: find('heif-convert'), heifInfo: find('heif-info'), djpeg: find('djpeg'), cjpeg: find('cjpeg') };
  return Object.values(tools).every(Boolean) ? heifConvert(tools) : undefined;
};

/** How this host makes a HEIC photo a JPEG, found once when the plugin loads. */
export const defaultConvertImage = converterFor();

/**
 * A text's files, read for its turn. `convertImage(bytes, { signal })`
 * makes a HEIC photo a JPEG; without it, such a photo is named, as one
 * this host can't convert or, with `convertRefused`, as one it converts
 * only for people the agent knows. One
 * deadline (`timeoutMs`) covers the whole text's downloads, and `signal`
 * (the daemon stopping, or "stop") ends them too. Limits are core's, so an
 * image that would fail the turn, or every later one once stored, is a
 * name instead. `stickers` counts the images that were sent as stickers.
 *
 * With `save({ id, name, bytes })`, which answers the path it saved to,
 * each photo and text file the turn reads is also saved (a sticker isn't),
 * so the agent has a file of it, not only a look. A converted photo is
 * saved as the JPEG the turn sees. `saved` lists where each went, and
 * `unsaved` why one couldn't be; the turn gets the file either way.
 */
export const readAttachments = async (client, attachments, { convertImage, convertRefused = false, timeoutMs = DOWNLOAD_TIMEOUT_MS, signal, warn = () => {}, save } = {}) => {
  const images = [];
  const texts = [];
  const unread = [];
  const saved = [];
  const unsaved = [];
  let stickers = 0;
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return { images, texts, unread, stickers, saved, unsaved };
  }
  const keep = async (attachment, bytes, name) => {
    if (typeof save !== 'function') {
      return;
    }
    try {
      saved.push({ name: nameOf(attachment), path: await save({ id: attachment.id, name, bytes }) });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      warn(`photon: ${nameOf(attachment)} could not be saved to the workspace: ${reason}; the turn is told it has no file of it.`);
      unsaved.push({ name: nameOf(attachment), reason });
    }
  };
  const deadline = AbortSignal.timeout(timeoutMs);
  const both = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const skip = (attachment, reason, why) => {
    if (why) {
      warn(`photon: ${nameOf(attachment)} ${why}; the turn is told it cannot be read.`);
    }
    unread.push({ name: nameOf(attachment), reason });
  };
  let imageBytes = 0;
  let textBytes = 0;
  // Every file is described at once, under its own short deadline, so each
  // is named to the turn even when the downloads run out of time.
  const lookups = AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(LOOKUP_TIMEOUT_MS)]);
  const usable = (listed) => typeof listed?.id === 'string' && listed.id.length > 0 && typeof client?.download === 'function' && typeof client?.attachment === 'function';
  const described = await Promise.allSettled(attachments.map((listed) => (usable(listed) ? describe(client, listed, lookups) : Promise.resolve(undefined))));
  for (const [index, listed] of attachments.entries()) {
    if (!usable(listed)) {
      skip(listed, 'failed', 'has no Photon download');
      continue;
    }
    if (described[index].status === 'rejected') {
      const error = described[index].reason;
      if (signal?.aborted) {
        skip(listed, 'timed-out');
      } else {
        skip(listed, 'failed', `could not be looked up: ${error instanceof Error ? error.message : String(error)}`);
      }
      continue;
    }
    const attachment = described[index].value;
    const type = typeOf(attachment);
    const image = isImageAttachmentMediaType(type);
    const convertible = !image && isConvertible(attachment);
    const text = !image && !convertible && isTextAttachment(attachment);
    if (!image && !convertible && !text) {
      skip(attachment, 'unsupported');
      continue;
    }
    if (convertible && typeof convertImage !== 'function') {
      skip(attachment, convertRefused ? 'not-converted' : 'unconvertible');
      continue;
    }
    let limit;
    if (image || convertible) {
      if (images.length >= IMAGE_ATTACHMENTS_MAX_REPLAY_COUNT) {
        skip(attachment, 'too-large', `is past the ${IMAGE_ATTACHMENTS_MAX_REPLAY_COUNT} images one message can carry`);
        continue;
      }
      limit = convertible ? CONVERTIBLE_MAX_BYTES : Math.min(IMAGE_ATTACHMENT_MAX_BYTES, IMAGE_ATTACHMENTS_MAX_TOTAL_BYTES - imageBytes);
    } else {
      limit = Math.min(TEXT_ATTACHMENT_MAX_BYTES, TEXT_ATTACHMENTS_MAX_TOTAL_BYTES - textBytes);
    }
    if (typeof attachment.totalBytes === 'number' && attachment.totalBytes > limit) {
      skip(attachment, 'too-large', `is ${attachment.totalBytes} bytes, over the ${limit} this message could still take`);
      continue;
    }
    if (both.aborted) {
      skip(attachment, 'timed-out', deadline.aborted ? `was not downloaded: this text's downloads took longer than ${timeoutMs}ms` : undefined);
      continue;
    }
    let got;
    try {
      got = await download(client, attachment.id, both, limit);
    } catch (error) {
      if (deadline.aborted) {
        skip(attachment, 'timed-out', `was not downloaded: this text's downloads took longer than ${timeoutMs}ms`);
      } else if (signal?.aborted) {
        skip(attachment, 'timed-out');
      } else {
        skip(attachment, 'failed', `could not be downloaded: ${error instanceof Error ? error.message : String(error)}`);
      }
      continue;
    }
    if (got.truncated) {
      skip(attachment, 'too-large', `is larger than the ${limit} bytes this message could still take`);
      continue;
    }
    if (image || convertible) {
      let bytes = got.body;
      let mediaType = type;
      if (convertible) {
        try {
          bytes = Buffer.from(await convertImage(got.body, { signal: both }));
          mediaType = 'image/jpeg';
        } catch (error) {
          skip(attachment, 'unreadable', `could not be converted to a JPEG: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        const room = Math.min(IMAGE_ATTACHMENT_MAX_BYTES, IMAGE_ATTACHMENTS_MAX_TOTAL_BYTES - imageBytes);
        if (bytes.length > room) {
          skip(attachment, 'too-large', `is ${bytes.length} bytes as a JPEG, over the ${room} this message could still take`);
          continue;
        }
      }
      const dimensions = imageDimensions(bytes, mediaType);
      if (dimensions === undefined) {
        skip(attachment, 'unreadable', `is not a complete ${mediaType} image`);
        continue;
      }
      if (dimensions.width > IMAGE_ATTACHMENT_MAX_DIMENSION || dimensions.height > IMAGE_ATTACHMENT_MAX_DIMENSION) {
        skip(attachment, 'too-large', `is ${dimensions.width}×${dimensions.height}, over the ${IMAGE_ATTACHMENT_MAX_DIMENSION}-pixel side the model can take`);
        continue;
      }
      imageBytes += bytes.length;
      images.push({ mediaType, data: bytes.toString('base64'), name: nameOf(attachment) });
      if (attachment.isSticker === true) {
        stickers += 1;
      } else {
        await keep(attachment, bytes, convertible ? jpegName(nameOf(attachment)) : attachment.fileName);
      }
      continue;
    }
    let decoded;
    try {
      decoded = new TextDecoder('utf-8', { fatal: true }).decode(got.body);
    } catch {
      skip(attachment, 'unreadable', 'is not UTF-8 text');
      continue;
    }
    textBytes += got.body.length;
    texts.push({ name: nameOf(attachment), text: decoded });
    await keep(attachment, got.body, attachment.fileName);
  }
  return { images, texts, unread, stickers, saved, unsaved };
};

/** A converted photo's name: the sender's, ending in .jpg. */
const jpegName = (name) => `${name.replace(/\.(heic|heif)$/i, '')}.jpg`;

/** Read text files, set into the message after what was said. */
const textBlocks = (texts) =>
  texts.map(({ name, text }) => `\n[Attached: ${name}. Its contents follow.]\n${text.replace(/\s+$/, '')}\n[End of ${name}]`).join('');

/**
 * The files the turn could not open, named with why, so the agent says it
 * has only the names rather than answering as though it had read them.
 * Images it was shown travel on the dispatch and aren't listed.
 */
export const unreadNote = (unread) => {
  if (unread.length === 0) {
    return '';
  }
  const listed = unread.slice(0, MAX_LISTED);
  const groups = new Map();
  for (const { name, reason } of listed) {
    groups.set(reason, [...(groups.get(reason) ?? []), name]);
  }
  const parts = [...groups].map(([reason, names]) => `${names.join(', ')} (${REASON_TEXT[reason]})`);
  const rest = unread.length - listed.length;
  const all = rest > 0 ? `${parts.join('; ')}; and ${rest} more` : parts.join('; ');
  return `\n[Attached, name only: ${all}. You have only the names, so say so rather than guessing at what is in them.]`;
};

/** A sticker sent on its own says so: the image alone doesn't. */
const stickerNote = (count) => {
  if (count === 0) {
    return '';
  }
  return count === 1
    ? '\n[They sent a sticker. It is attached as an image.]'
    : `\n[They sent ${count} stickers. They are attached as images.]`;
};

/**
 * Where the files the turn reads were saved, so the agent can send or use
 * them, and which couldn't be, so it doesn't promise a file it hasn't got.
 */
const savedNote = (saved = [], unsaved = []) => {
  let note = '';
  if (saved.length > 0) {
    const list = saved.map(({ name, path: at }) => `${name} at ${at}`).join('; ');
    note += saved.length === 1
      ? `\n[Saved in your workspace: ${list}. Use that path to send, attach or edit it with your tools.]`
      : `\n[Saved in your workspace: ${list}. Use those paths to send, attach or edit them with your tools.]`;
  }
  if (unsaved.length > 0) {
    const list = unsaved.map(({ name, reason }) => `${name} (${reason})`).join('; ');
    note += unsaved.length === 1
      ? `\n[Not saved as a file: ${list}. You can see it here, but you have no file of it to send or attach.]`
      : `\n[Not saved as files: ${list}. You can see them here, but you have no files of them to send or attach.]`;
  }
  return note;
};

/** What the person typed, then the files read into it, then a sticker said as one, then where files were saved, then the files it has only by name. */
export const userMessageFor = (text, { texts, unread, stickers, saved, unsaved }) => {
  const message = `${text}${textBlocks(texts)}${stickerNote(stickers)}${savedNote(saved, unsaved)}${unreadNote(unread)}`;
  return text.length > 0 ? message : message.replace(/^\n/, '');
};
