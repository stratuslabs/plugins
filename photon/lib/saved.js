import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

/**
 * Saving a file someone texted the agent into its workspace, so the agent
 * has more than a look at it: a photo it can put on a contact card, send on
 * with `imessage.send_file`, or edit. Only a principal's files are saved
 * (the adapter decides), so nothing here records provenance: a file from
 * someone the agent answers as `user` reads back as its own, which it is.
 *
 * The rules are channel-slack's for the files it saves: the directory is
 * the workspace's own, never reached through a link; a file is created
 * new and never written over; and the directory is bounded, with a save
 * refused rather than older files deleted to make room. A file is written
 * whole under a hidden `.partial` name first and only then given its own,
 * so a name the agent is told about never holds half a file.
 */

/** Under the agent's workspace, where texted files are saved. */
export const SAVED_DIR = path.join('attachments', 'photon');

/** The most bytes one agent's saved files may weigh here, together. */
export const SAVED_MAX_BYTES = 256 * 1024 * 1024;

/** The most saved files one agent keeps here, whatever they weigh. */
export const SAVED_MAX_FILES = 1_000;

/**
 * The most UTF-8 bytes the readable part of a saved name takes. With the
 * time and Photon's id in front, and the hidden `.partial` name it is
 * written under first, the whole name stays under the 255 bytes a file
 * name may take, whatever script it is written in.
 */
const SAVED_NAME_MAX_BYTES = 120;

/** `text` cut to at most `maxBytes` of UTF-8, between characters. */
const withinUtf8Bytes = (text, maxBytes) => {
  let kept = '';
  let bytes = 0;
  for (const character of text) {
    bytes += Buffer.byteLength(character);
    if (bytes > maxBytes) {
      break;
    }
    kept += character;
  }
  return kept;
};

/**
 * A name safe to join under the directory. The name came from the
 * sender's phone, so separators, `..`, spaces, control characters and
 * every other symbol are replaced rather than trusted. Letters, marks and
 * digits are kept in any script, composed (NFC), so "отчёт.pdf" is saved
 * under that name and not as a bare "pdf"; a name past the bound is cut
 * before its extension, which is kept. It starts with the time and
 * Photon's id, so the same file sent twice is two files, not a name
 * already taken.
 */
export const savedName = ({ id, name }, now) => {
  const readable = ((name ?? '').split(/[\\/]/).pop() ?? '')
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '_')
    .replace(/^[._]+/, '');
  const extension = /\.[\p{L}\p{M}\p{N}]{1,16}$/u.exec(readable)?.[0] ?? '';
  const base = Buffer.byteLength(readable) <= SAVED_NAME_MAX_BYTES
    ? readable
    : withinUtf8Bytes(readable.slice(0, readable.length - extension.length), SAVED_NAME_MAX_BYTES - Buffer.byteLength(extension)) + extension;
  const tag = tagOf(id);
  return [now.toString(36), ...(tag.length > 0 ? [tag] : []), base.length > 0 ? base : 'attachment'].join('-');
};

/** The tag a saved name carries for Photon's id, the way `savedName` writes it. */
const tagOf = (id) => (id ?? '').replace(/[^A-Za-z0-9]+/g, '').slice(0, 32);

/**
 * The file this attachment was already saved as, if any. A text is read
 * again after a restart that came before its turn was recorded, and Photon
 * may send one twice; its attachment keeps its id, so the second read finds
 * the first save rather than making a copy.
 */
const alreadySaved = async (dir, names, id) => {
  const tag = tagOf(id);
  if (tag.length === 0) {
    return undefined;
  }
  for (const name of names) {
    // A hidden name is a write that never finished.
    if (!name.startsWith('.') && name.slice(name.indexOf('-') + 1).startsWith(`${tag}-`)) {
      const at = path.join(dir, name);
      const info = await lstat(at).catch(() => undefined);
      if (info?.isFile()) {
        return at;
      }
    }
  }
  return undefined;
};

/**
 * Refuses a save that would take the directory past `maxBytes` of regular
 * files together, or past `maxFiles` entries. Deleting on a texter's say is
 * a worse failure than a full directory.
 */
const ensureRoom = async (dir, names, incoming, { maxBytes, maxFiles }) => {
  if (names.length >= maxFiles) {
    throw new Error(`${dir} already holds ${maxFiles} saved files; remove some there to save more`);
  }
  let total = 0;
  for (const name of names) {
    const info = await lstat(path.join(dir, name)).catch(() => undefined);
    total += info?.isFile() ? info.size : 0;
  }
  if (total + incoming > maxBytes) {
    throw new Error(`saved files in ${dir} would pass their ${maxBytes}-byte bound; remove some there to save more`);
  }
};

/**
 * The directory, made one component at a time and never through a link
 * (a recursive mkdir would follow a link planted at `attachments` and make
 * `photon` wherever it points), then checked to be exactly where the
 * workspace says.
 */
const savedDirectory = async (workspace) => {
  let at = workspace;
  for (const part of SAVED_DIR.split(path.sep)) {
    at = path.join(at, part);
    await mkdir(at, { mode: 0o700 }).catch((error) => {
      if (error?.code !== 'EEXIST') {
        throw error;
      }
    });
    const info = await lstat(at);
    if (!info.isDirectory()) {
      throw new Error(`${at} is not a directory of the workspace's own`);
    }
  }
  const dir = await realpath(at);
  if (dir !== path.join(await realpath(workspace), SAVED_DIR)) {
    throw new Error(`${at} is a link, not the workspace's own directory`);
  }
  return dir;
};

const taken = (target) => Object.assign(new Error(`EEXIST: ${target} is already taken`), { code: 'EEXIST' });

/**
 * Saves one file and answers its absolute path. `workspaces` is the host's
 * seam (PluginContext.workspaces): `prepare` makes the agent's workspace
 * with the host's permissions. Saves into one directory run one at a time,
 * so two at once can't both measure the same room and both write. `write`
 * is for tests.
 */
export const createFileSaver = ({ workspaces, now = Date.now, maxBytes = SAVED_MAX_BYTES, maxFiles = SAVED_MAX_FILES, write = (handle, bytes) => handle.writeFile(bytes) }) => {
  const chains = new Map();
  const serialized = (key, run) => {
    const next = (chains.get(key) ?? Promise.resolve()).catch(() => undefined).then(run);
    const settled = next.catch(() => undefined);
    chains.set(key, settled);
    void settled.then(() => {
      if (chains.get(key) === settled) {
        chains.delete(key);
      }
    });
    return next;
  };
  return async (agentId, { id, name, bytes }) => {
    const dir = await savedDirectory(workspaces.prepare(agentId));
    return serialized(dir, async () => {
      const names = await readdir(dir);
      const earlier = await alreadySaved(dir, names, id);
      if (earlier !== undefined) {
        return earlier;
      }
      await ensureRoom(dir, names, bytes.length, { maxBytes, maxFiles });
      const target = path.join(dir, savedName({ id, name }, now()));
      if (await lstat(target).then(() => true, () => false)) {
        throw taken(target);
      }
      const partial = path.join(dir, `.${path.basename(target)}.partial`);
      // O_EXCL and O_NOFOLLOW guard the last component only, so the open
      // file is checked against its name before a byte is written: a
      // directory swapped for a link on the way is caught, not followed,
      // and the file is left rather than removed through a name that just
      // proved it can move.
      const handle = await open(partial, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
      let removable = false;
      let whole = false;
      try {
        const [canonical, named, held] = await Promise.all([
          realpath(partial).catch(() => undefined),
          lstat(partial).catch(() => undefined),
          handle.stat(),
        ]);
        if (canonical !== partial || named === undefined || named.dev !== held.dev || named.ino !== held.ino) {
          throw new Error(`${partial} moved as it was created`);
        }
        removable = true;
        await write(handle, bytes);
        await handle.sync();
        whole = true;
      } finally {
        await handle.close();
        if (removable && !whole) {
          await unlink(partial).catch(() => {});
        }
      }
      // Its own name only once it is whole. Checked again just before, in
      // case something took the name meanwhile: rename would replace it.
      if (await lstat(target).then(() => true, () => false)) {
        await unlink(partial).catch(() => {});
        throw taken(target);
      }
      try {
        await rename(partial, target);
      } catch (error) {
        await unlink(partial).catch(() => {});
        throw error;
      }
      return target;
    });
  };
};
