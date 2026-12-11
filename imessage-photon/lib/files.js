import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';

/**
 * Reading a file to send over iMessage. The daemon reads it, and no
 * sandbox holds the daemon, while the file is usually in the agent's
 * workspace, where the agent's shell can change it at any moment. These
 * rules are plugin-discord's and channel-slack's for their uploads.
 */

/** The most the Advanced iMessage SDK sends in one call (its gRPC message limit). */
export const FILE_MAX_BYTES = 100 * 1024 * 1024;

/**
 * How far a file's change time may run past the record of the tool result
 * naming it: the rest of the millisecond the record was stamped in, as in
 * channel-slack. A coarser filesystem fails closed: the file isn't sent.
 */
const PRODUCED_AT_SLACK_MS = 1;

const refused = (why) => Object.assign(new Error(why), { refused: true });

/**
 * A file's name and bytes, read as itself, or throw saying why not, in
 * words that follow the file's name ("chart.png: it is a link ..."):
 * never through a link at its name, never a file with a second name (a
 * hard link to one the agent may not read), only a regular file, and the
 * handle has to be the file the name was checked on. With `producedAt`
 * (epoch ms of the tool result naming it), a file changed since then is
 * refused: by now it may hold a later turn's file.
 */
export const readOwnFile = async (filePath, { producedAt, maxBytes = FILE_MAX_BYTES } = {}) => {
  const name = path.basename(filePath);
  const writtenBefore = Number.isFinite(producedAt) ? producedAt + PRODUCED_AT_SLACK_MS : undefined;
  const changed = () => refused('it was changed after the turn that made it, so it may be another file now');
  let named;
  try {
    named = await lstat(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      throw refused("it isn't there any more");
    }
    throw error;
  }
  if (named.isSymbolicLink()) {
    throw refused('it is a link, so it may lead to a file the agent may not read');
  }
  if (!named.isFile()) {
    throw refused('it is not a regular file');
  }
  if (named.nlink !== 1) {
    throw refused('it has another name too (a hard link), so it may be a file the agent may not read');
  }
  if (writtenBefore !== undefined && named.ctimeMs >= writtenBefore) {
    throw changed();
  }
  let handle;
  try {
    // A link put there since the check fails here instead of being
    // followed, and a pipe can't hold the open.
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (error?.code === 'ELOOP') {
      throw refused('it became a link as it was opened');
    }
    throw error;
  }
  try {
    const opened = await handle.stat();
    if (opened.ino !== named.ino || opened.dev !== named.dev || !opened.isFile() || opened.nlink !== 1) {
      throw refused('it was replaced as it was opened');
    }
    if (writtenBefore !== undefined && opened.ctimeMs >= writtenBefore) {
      throw changed();
    }
    if (opened.size > maxBytes) {
      throw refused(`it is ${opened.size} bytes, over the ${maxBytes} bytes one send takes`);
    }
    const data = await handle.readFile();
    const after = await handle.stat();
    if (after.ctimeMs !== opened.ctimeMs || after.size !== data.length || data.length > maxBytes) {
      throw refused('it changed while it was read');
    }
    return { name, data, identity: { dev: opened.dev, ino: opened.ino } };
  } finally {
    await handle.close();
  }
};

const within = (root, target) => {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

/**
 * A file inside `root` (the agent's workspace), read as `readOwnFile`
 * reads one. `requested` is absolute or relative to the root. The path is
 * resolved through its links first, so a link inside the root to a file
 * outside it is refused, and checked again once the file is read: what
 * was sent has to be the one file the canonical path inside the root
 * names, so a directory swapped for a link while the file was opened is
 * caught rather than followed.
 */
export const readFileInside = async (root, requested) => {
  if (typeof requested !== 'string' || requested.trim().length === 0) {
    throw new Error('path is required: the file to send, absolute or relative to your workspace.');
  }
  let realRoot;
  try {
    realRoot = await realpath(root);
  } catch {
    throw new Error("This agent's workspace doesn't exist yet, so there is no file in it to send.");
  }
  const outside = () => new Error(`Refusing ${requested}: it is outside this agent's workspace, and only files in the workspace can be sent.`);
  const candidate = path.resolve(realRoot, requested);
  let real;
  try {
    real = await realpath(candidate);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      throw new Error(`${requested} doesn't exist.`);
    }
    throw error;
  }
  if (!within(realRoot, real)) {
    throw outside();
  }
  let file;
  try {
    file = await readOwnFile(real);
  } catch (error) {
    throw error?.refused ? new Error(`Refusing ${requested}: ${error.message}.`) : error;
  }
  let again;
  try {
    again = await realpath(real);
  } catch {
    throw new Error(`Refusing ${requested}: it moved while it was read.`);
  }
  const still = await lstat(again).catch(() => undefined);
  if (!within(realRoot, again) || still?.ino !== file.identity.ino || still?.dev !== file.identity.dev) {
    throw outside();
  }
  return file;
};
