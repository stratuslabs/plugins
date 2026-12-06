import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { chunk } from './chunk.js';

const Routes = {
  channel: (channel) => `/channels/${channel}`,
  channelMessages: (channel) => `/channels/${channel}/messages`,
  channelMessage: (channel, message) => `/channels/${channel}/messages/${message}`,
  channelTyping: (channel) => `/channels/${channel}/typing`,
  ownReaction: (channel, message, emoji) => `/channels/${channel}/messages/${message}/reactions/${encodeURIComponent(emoji)}/@me`,
  threads: (channel, message) => `/channels/${channel}/messages/${message}/threads`,
};

/** SUPPRESS_EMBEDS: no link previews unless asked for. */
const SUPPRESS_EMBEDS = 1 << 2;

/**
 * Nothing an agent writes pings anyone: `@everyone`, a role or a user id in
 * the text stays text. A reply doesn't ping its author either.
 */
const NO_PINGS = { parse: [], replied_user: false };

/**
 * Post `text` in a channel or thread, split into Discord-sized messages.
 * The first part replies to `replyTo` when given. Returns the posted ids in
 * order.
 */
export const postText = async (rest, channelId, text, { replyTo, embeds = false } = {}) => {
  const ids = [];
  for (const [index, part] of chunk(text).entries()) {
    const body = {
      content: part,
      allowed_mentions: NO_PINGS,
      ...(embeds ? {} : { flags: SUPPRESS_EMBEDS }),
      ...(index === 0 && replyTo ? { message_reference: { message_id: replyTo, fail_if_not_exists: false } } : {}),
    };
    const posted = await rest.post(Routes.channelMessages(channelId), { body });
    ids.push(posted.id);
  }
  return ids;
};

/** Replace one message's text: the streaming edit. Text over the limit is the caller's to split. */
export const editText = (rest, channelId, messageId, text) =>
  rest.patch(Routes.channelMessage(channelId, messageId), { body: { content: text, allowed_mentions: NO_PINGS } });

/** Post one message with components (an approval prompt). Returns its id. */
export const postPrompt = async (rest, channelId, { content, components }, { replyTo } = {}) => {
  const posted = await rest.post(Routes.channelMessages(channelId), {
    body: {
      content,
      components,
      allowed_mentions: NO_PINGS,
      flags: SUPPRESS_EMBEDS,
      ...(replyTo ? { message_reference: { message_id: replyTo, fail_if_not_exists: false } } : {}),
    },
  });
  return posted.id;
};

/** Rewrite a prompt: new text, and the buttons it still offers (none once settled). */
export const editPrompt = (rest, channelId, messageId, { content, components = [] }) =>
  rest.patch(Routes.channelMessage(channelId, messageId), { body: { content, components, allowed_mentions: NO_PINGS } });

/**
 * Answer a button click. Discord wants this within three seconds or shows
 * the clicker "This interaction failed". It is authorized by the
 * interaction's own token, not the bot's.
 */
export const answerInteraction = (rest, interaction, body) =>
  rest.post(`/interactions/${interaction.id}/${interaction.token}/callback`, { body, auth: false });

/** Take a message down: a streamed piece the reply no longer needs. One already gone (404) counts as taken down. */
export const removeMessage = async (rest, channelId, messageId) => {
  try {
    await rest.delete(Routes.channelMessage(channelId, messageId));
  } catch (error) {
    if (error?.status !== 404) {
      throw error;
    }
  }
};

/**
 * The emoji for each reaction core lets a silent turn name
 * (`SILENT_REACTIONS`, card 1078): its channel-neutral names, as Discord
 * shows them.
 */
export const REACTION_EMOJI = Object.freeze({ thumbsup: '👍', laughing: '😆', heart: '❤️', tada: '🎉' });

/**
 * Put the bot's own reaction on a message. Needs Add Reactions and Read
 * Message History there; adding one it has already left changes nothing.
 */
export const react = (rest, channelId, messageId, emoji) => rest.put(Routes.ownReaction(channelId, messageId, emoji));

/** "Agent is typing…" for about ten seconds. */
export const typing = (rest, channelId) => rest.post(Routes.channelTyping(channelId));

/**
 * Open a thread on a top-level message and return its id: a mention in a
 * channel is answered in a thread of its own, one session per thread.
 */
export const threadFrom = async (rest, channelId, messageId, name) => {
  const thread = await rest.post(Routes.threads(channelId, messageId), {
    body: { name: (name.trim() || 'Conversation').slice(0, 100), auto_archive_duration: 1440 },
  });
  return thread.id;
};

/**
 * The thread already opened on a message, if there is one: Discord allows
 * one per message and gives it the message's id. Undefined when there is
 * none, or it can't be read.
 */
export const threadOn = async (rest, channelId, messageId) => {
  try {
    const channel = await rest.get(Routes.channel(messageId));
    return [10, 11, 12].includes(channel?.type) && channel.parent_id === channelId ? channel.id : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The most a bot may upload in one file to a server with no boost, and to
 * a DM. A boosted server takes more, but the bot can't cheaply tell, so
 * this is the one limit it holds to.
 */
export const UPLOAD_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Open a tool's file for an upload as itself, or throw saying why not. The
 * daemon reads it, and no sandbox holds the daemon, while the file is
 * usually in the agent's workspace, where the agent's shell can put a link
 * in its place between the tool returning and the upload. So: never
 * through a symbolic link at its name, never when it has a second name (a
 * hard link to a file the agent may not read), only a regular file (a pipe
 * would hold the upload forever), and the handle must be the file the name
 * was checked on. The caller closes the handle.
 */
const openOwnFile = async (filePath) => {
  const name = path.basename(filePath);
  const refused = (why) => new Error(`${name} ${why}; it was not uploaded`);
  const named = await lstat(filePath);
  if (named.isSymbolicLink()) {
    throw refused('is a link, so it may lead to a file the agent may not read');
  }
  if (!named.isFile()) {
    throw refused('is not a regular file');
  }
  // Counted on the name, before it is opened: a hard link opened and then
  // unlinked from the workspace would leave the handle one name, the one
  // the agent may not read.
  if (named.nlink !== 1) {
    throw refused('has another name too (a hard link), so it may be a file the agent may not read');
  }
  let handle;
  try {
    // A link put there since the check fails here instead of being
    // followed, and a pipe can't hold the open.
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (error?.code === 'ELOOP') {
      throw refused('became a link as it was opened');
    }
    throw error;
  }
  try {
    const opened = await handle.stat();
    if (opened.ino !== named.ino || opened.dev !== named.dev || !opened.isFile()) {
      throw refused('was replaced as it was opened');
    }
    return { handle, size: opened.size };
  } catch (error) {
    await handle.close();
    throw error;
  }
};

/**
 * Upload a local file as a message of its own (a chart, a screenshot a
 * tool made), named by its basename, with `title` as its text when given.
 * Read as itself (see `openOwnFile`) through one open handle, so what is
 * checked is what is sent. Returns the message id.
 */
export const uploadFile = async (rest, channelId, filePath, { title } = {}) => {
  const { handle, size } = await openOwnFile(filePath);
  let data;
  try {
    if (size > UPLOAD_MAX_BYTES) {
      throw new Error(`${path.basename(filePath)} is ${size} bytes, over the ${UPLOAD_MAX_BYTES} bytes Discord takes from a bot`);
    }
    data = await handle.readFile();
  } finally {
    await handle.close();
  }
  if (data.length > UPLOAD_MAX_BYTES) {
    throw new Error(`${path.basename(filePath)} grew past the ${UPLOAD_MAX_BYTES} bytes Discord takes from a bot while it was read`);
  }
  const posted = await rest.post(Routes.channelMessages(channelId), {
    body: { ...(title ? { content: title.slice(0, 2000) } : {}), allowed_mentions: NO_PINGS, flags: SUPPRESS_EMBEDS },
    files: [{ name: path.basename(filePath), data }],
  });
  return posted.id;
};
