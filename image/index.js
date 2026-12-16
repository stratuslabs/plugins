// image.generate: an agent makes a picture from a text description with
// OpenAI's Image API, saves it in its own workspace under images/, and gets
// the path back to send with a channel's file tool (imessage.send_file, say).
// It is also shown the picture, so it can check it before sending.
//
// The key is the calling agent's stored `openai.apiKey`, resolved per call:
// never the environment, never another agent's. Each call is billed to that
// key, so there is a per-agent daily allowance on top of whatever spend
// limit the key itself carries.

import { constants } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';

import { resolvePluginAgentConfig } from '@stratusagent/plugins';
import { canonicalRoots, openContained, resolveWithinRoots } from '@stratusagent/tool-fs';

export const IMAGE_GENERATE_TOOL_NAME = 'image.generate';
export const IMAGES_ENDPOINT = 'https://api.openai.com/v1/images/generations';
export const CREDENTIAL_NAME = 'openai.apiKey';
const PLUGIN_NAME = '@stratusagent/plugin-image';

export const DEFAULTS = Object.freeze({
  // OpenAI's fast everyday model (the image generation guide, Dec 2026).
  model: 'gpt-image-2.6-flare',
  quality: 'medium',
  // Smaller and quicker than PNG, and what a phone shows anyway.
  format: 'jpeg',
  maxImagesPerDay: 20,
  // The guide says a complex prompt can take up to 2 minutes.
  timeoutSeconds: 180,
});

const QUALITIES = ['low', 'medium', 'high', 'xhigh', 'max', 'auto'];
const FORMATS = ['jpeg', 'png', 'webp'];
const SIZES = { square: '1024x1024', landscape: '1536x1024', portrait: '1024x1536' };

// A 1536x1024 PNG at the highest quality is a few megabytes, and base64
// makes it a third bigger. Anything past this is not an answer to read whole.
const MAX_ANSWER_BYTES = 48 * 1024 * 1024;
const MAX_ERROR_TEXT = 400;

const WRITE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NONBLOCK ?? 0);

/** What an image's first bytes say it is, or undefined for anything else. */
export const sniffImage = (bytes) => {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { extension: 'jpg', mediaType: 'image/jpeg' };
  }
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { extension: 'png', mediaType: 'image/png' };
  }
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') {
    return { extension: 'webp', mediaType: 'image/webp' };
  }
  return undefined;
};

const misconfigured = (key, said) =>
  new Error(`plugins["${PLUGIN_NAME}"].${key} ${said}. Fix it in the Stratus config and restart the daemon.`);

/** This agent's settings, checked: a bad value fails the call before any request, naming the key. */
const settingsFor = (config, agentId) => {
  const resolved = resolvePluginAgentConfig(config, agentId);
  const model = resolved.model ?? DEFAULTS.model;
  if (typeof model !== 'string' || model.trim() === '') {
    throw misconfigured('model', 'is empty; leave it out for the default');
  }
  const quality = resolved.quality ?? DEFAULTS.quality;
  if (!QUALITIES.includes(quality)) {
    throw misconfigured('quality', `is ${JSON.stringify(quality)}; it takes ${QUALITIES.join(', ')}`);
  }
  const format = resolved.format ?? DEFAULTS.format;
  if (!FORMATS.includes(format)) {
    throw misconfigured('format', `is ${JSON.stringify(format)}; it takes ${FORMATS.join(', ')}`);
  }
  // Zero is a real setting: it turns the tool off for one agent without
  // editing its soul.
  const maxImagesPerDay = resolved.maxImagesPerDay ?? DEFAULTS.maxImagesPerDay;
  if (!Number.isInteger(maxImagesPerDay) || maxImagesPerDay < 0) {
    throw misconfigured('maxImagesPerDay', 'has to be a whole number, 0 or more');
  }
  const timeoutSeconds = resolved.timeoutSeconds ?? DEFAULTS.timeoutSeconds;
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 10 || timeoutSeconds > 600) {
    throw misconfigured('timeoutSeconds', 'has to be a whole number of seconds from 10 to 600');
  }
  return { model: model.trim(), quality, format, maxImagesPerDay, timeoutSeconds };
};

/**
 * The per-agent, per-day allowance, kept in the process, like web.search's:
 * a restart forgives the count. Its job is to stop a runaway loop inside one
 * daemon's lifetime; the spend limit on the key is the cap on money.
 */
const createDailyAllowance = () => {
  const used = new Map();
  return (agentId, limit, now) => {
    const day = now.toISOString().slice(0, 10);
    const entry = used.get(agentId);
    const count = entry?.day === day ? entry.count : 0;
    if (count >= limit) {
      throw new Error(
        `Agent ${agentId} has used its ${limit} ${IMAGE_GENERATE_TOOL_NAME} calls for today (UTC). `
        + `Raise maxImagesPerDay under plugins["${PLUGIN_NAME}"], or wait for the count to reset at midnight UTC.`,
      );
    }
    // Counted before the request and never refunded: a call OpenAI failed
    // may still have been billed, and a cap that refunds failures is no cap
    // on a loop that fails.
    used.set(agentId, { day, count: count + 1 });
  };
};

const clip = (text) => (text.length > MAX_ERROR_TEXT ? `${text.slice(0, MAX_ERROR_TEXT)}…` : text);

/** Read a response body as text, refusing one bigger than `maxBytes` without holding it all. */
const readCapped = async (response, maxBytes) => {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`OpenAI's answer was larger than ${maxBytes} bytes, so it was not read.`);
  }
  if (!response.body) {
    return '';
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`OpenAI's answer was larger than ${maxBytes} bytes, so it was not read.`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
};

/** OpenAI's error answer as a sentence the agent can act on. The key never appears in it. */
const failure = (status, text, key) => {
  let error;
  try {
    error = JSON.parse(text)?.error;
  } catch {
    error = undefined;
  }
  // The key itself, and the masked hint OpenAI echoes in a 401 (its prefix,
  // stars and its last four characters), which is still part of the key.
  const scrub = (value) => (typeof value === 'string'
    ? clip(value.split(key).join('[the key]').replace(/sk-[A-Za-z0-9_-]*\*+[A-Za-z0-9_-]*/g, '[the key]'))
    : '');
  const message = scrub(error?.message);
  const code = typeof error?.code === 'string' ? error.code : undefined;
  if (status === 401) {
    return new Error(
      `OpenAI refused the key in ${CREDENTIAL_NAME} (401)${message ? `: ${message}` : '.'} `
      + `Check the key in the OpenAI dashboard, then store it again with \`stratus credential set ${CREDENTIAL_NAME}\`.`,
    );
  }
  if (code === 'moderation_blocked') {
    return new Error(`OpenAI would not make this image (moderation_blocked)${message ? `: ${message}` : '.'} Retrying won't help; change the prompt.`);
  }
  return new Error(`OpenAI answered ${status}${code ? ` (${code})` : ''}: ${message || scrub(text) || 'no detail given.'}`);
};

const stamp = (date) => date.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

/**
 * image.generate. `options` are what setup hands over from the plugin
 * context (workspaces, credentials, log), plus seams for tests: `fetch`,
 * `now`, `suffix` (the file name's random part), `maxBytes` and `timeoutMs`.
 */
export const createImageGenerateTool = (config = {}, options = {}) => {
  const { workspaces, credentials, log } = options;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = options.now ?? (() => new Date());
  const maxBytes = options.maxBytes ?? MAX_ANSWER_BYTES;
  const suffix = options.suffix ?? (() => randomBytes(3).toString('hex'));
  const consume = createDailyAllowance();

  return {
    name: IMAGE_GENERATE_TOOL_NAME,
    activity: 'making an image',
    description:
      'Make a picture from a text description with OpenAI\'s image model. It is saved in your workspace under images/ '
      + 'and you get its path, to send with a file tool such as imessage.send_file; you are also shown the picture. '
      + 'Describe the subject, style, setting and any text to appear in it. Each call is billed to the operator\'s '
      + 'OpenAI account and counts against a daily limit.',
    risk: 'safe',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'What the picture shows, in plain words.' },
        size: {
          type: 'string',
          enum: Object.keys(SIZES),
          description: 'square (1024×1024, the default), landscape (1536×1024) or portrait (1024×1536).',
        },
      },
      required: ['prompt'],
    },
    async execute(input, session, context = {}) {
      const prompt = typeof input?.prompt === 'string' ? input.prompt.trim() : '';
      if (!prompt) {
        throw new Error('image.generate needs "prompt": a description of the picture to make.');
      }
      const sizeName = input?.size ?? 'square';
      const size = Object.hasOwn(SIZES, sizeName) ? SIZES[sizeName] : undefined;
      if (size === undefined) {
        throw new Error(`image.generate: "size" is square, landscape or portrait, not ${JSON.stringify(sizeName)}.`);
      }
      const agentId = session.agent.id;
      const settings = settingsFor(config, agentId);
      if (workspaces === undefined) {
        throw new Error('This Stratus host gives agents no workspace, so image.generate has nowhere to save a picture.');
      }
      if (credentials === undefined) {
        throw new Error(`No credential store is configured, so ${CREDENTIAL_NAME} cannot be resolved. Run \`stratus credential set ${CREDENTIAL_NAME}\` and restart the daemon.`);
      }
      const stored = await credentials.resolve(session.agent, CREDENTIAL_NAME);
      const key = typeof stored === 'string' ? stored.trim() : '';
      if (!key) {
        throw new Error(`${CREDENTIAL_NAME} is empty for this agent. Store an OpenAI API key with \`stratus credential set ${CREDENTIAL_NAME}\`.`);
      }
      // The workspace is made ready before anything is spent, so a host that
      // cannot give this agent one fails the call without a billed image.
      const workspace = workspaces.prepare(agentId);
      if ((await canonicalRoots([workspace])).length === 0) {
        throw new Error(`This agent's workspace (${workspace}) could not be opened, so image.generate has nowhere to save a picture.`);
      }
      consume(agentId, settings.maxImagesPerDay, now());

      const timeoutMs = options.timeoutMs ?? settings.timeoutSeconds * 1000;
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
      let text;
      let status;
      try {
        const response = await fetchImpl(IMAGES_ENDPOINT, {
          method: 'POST',
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            model: settings.model,
            prompt,
            n: 1,
            size,
            quality: settings.quality,
            output_format: settings.format,
            // OpenAI asks for a stable per-user id so abuse is traced to one
            // user rather than the whole account. A hash of the agent id
            // says which agent without naming it or the person it serves.
            safety_identifier: createHash('sha256').update(`stratus-agent:${agentId}`).digest('hex'),
          }),
          signal,
        });
        status = response.status;
        text = await readCapped(response, maxBytes);
      } catch (error) {
        if (context.signal?.aborted) {
          throw context.signal.reason instanceof Error ? context.signal.reason : error;
        }
        if (timeout.aborted) {
          throw new Error(`OpenAI did not answer within ${settings.timeoutSeconds} s. Try again, or raise timeoutSeconds under plugins["${PLUGIN_NAME}"].`);
        }
        throw error;
      }
      if (status !== 200) {
        throw failure(status, text, key);
      }

      let answer;
      try {
        answer = JSON.parse(text);
      } catch {
        throw new Error('OpenAI answered 200 with something that is not JSON, so no image was saved.');
      }
      const b64 = answer?.data?.[0]?.b64_json;
      if (typeof b64 !== 'string' || b64 === '') {
        throw new Error('OpenAI answered without an image, so nothing was saved.');
      }
      const bytes = Buffer.from(b64, 'base64');
      const kind = sniffImage(bytes);
      if (kind === undefined) {
        throw new Error('OpenAI\'s answer did not hold a JPEG, PNG or WebP image, so nothing was saved.');
      }

      let saved;
      for (let attempt = 0; saved === undefined; attempt += 1) {
        const name = `image-${stamp(now())}-${suffix()}.${kind.extension}`;
        // Resolved inside the workspace before anything is created, so an
        // images/ that is a symlink out of it is refused, not written through.
        const resolved = await resolveWithinRoots([workspace], path.join('images', name), { allowMissing: true });
        await mkdir(path.dirname(resolved.path), { recursive: true });
        let handle;
        try {
          // Exclusive and no-follow: a new file or nothing, never a replaced one.
          handle = await openContained(resolved, WRITE_FLAGS, 0o600);
        } catch (error) {
          if (error?.code === 'EEXIST' && attempt < 2) continue;
          throw error;
        }
        try {
          await handle.writeFile(bytes);
        } finally {
          await handle.close();
        }
        saved = resolved;
      }

      let notShown;
      if (typeof context.attachImage === 'function') {
        try {
          context.attachImage({ mediaType: kind.mediaType, data: b64, name: path.basename(saved.path) });
        } catch (error) {
          notShown = error instanceof Error ? error.message : String(error);
        }
      } else {
        notShown = 'This host cannot hand images to the model.';
      }

      const tokens = Number.isInteger(answer?.usage?.output_tokens) ? `, ${answer.usage.output_tokens} output tokens` : '';
      // That an image was made, for whom, and how big. Never the prompt,
      // which is user content.
      log?.(`${IMAGE_GENERATE_TOOL_NAME} for ${agentId}: ${settings.model} ${size} ${settings.quality}, ${bytes.length} bytes${tokens}`);

      return {
        path: path.relative(saved.root, saved.path),
        absolutePath: saved.path,
        bytes: bytes.length,
        size,
        model: settings.model,
        shown: notShown === undefined,
        ...(notShown !== undefined ? { notShown } : {}),
      };
    },
  };
};

export const createPlugin = (config = {}) => ({
  name: 'image',
  setup(context) {
    context.tools.register(createImageGenerateTool(config, {
      workspaces: context.workspaces,
      credentials: context.credentials,
      log: context.log,
    }));
  },
});
