// openai.ask: an agent asks an OpenAI model (GPT-6.3 Astra unless the
// operator picks another) a question and gets the text answer back. It can
// send images from its own workspace with the question, so an agent that
// renders a layout can ask for a critique of the picture.
//
// The agent keeps its own model for the conversation. This is a tool it
// calls for one job at a time, and the model it asks sees only what the call
// sends: the prompt and the images, never the conversation.
//
// The key is the calling agent's stored `openai.apiKey`, resolved per call:
// never the environment, never another agent's. It is only ever sent to
// api.openai.com, which is why the address is not a setting.

import { constants } from 'node:fs';
import { createHash } from 'node:crypto';

import { protectedPathGuard, resolvePluginAgentConfig } from '@stratusagent/plugins';
import { canonicalRoots, openContained, PathOutsideRootError, resolveWithinRoots } from '@stratusagent/tool-fs';

export const OPENAI_ASK_TOOL_NAME = 'openai.ask';
export const RESPONSES_ENDPOINT = 'https://api.openai.com/v1/responses';
export const CREDENTIAL_NAME = 'openai.apiKey';
const PLUGIN_NAME = '@stratusagent/plugin-openai-ask';

export const DEFAULTS = Object.freeze({
  // OpenAI's flagship reasoning model (its models page, Dec 2026).
  model: 'gpt-6.3-astra',
  // A reasoning model at $8/$40 per million tokens: this is a cap on a loop,
  // not a budget. The spend limit on the key is the cap on money.
  maxCallsPerDay: 50,
  // A reasoning model can think for minutes on a hard question.
  timeoutSeconds: 300,
});

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** The most images one call sends. */
export const MAX_IMAGES = 10;
/** The biggest image one call sends. Base64 makes it a third bigger on the wire. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
// 128,000 output tokens is about half a megabyte of text. Anything past this
// is not an answer to read whole.
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
const MAX_ERROR_TEXT = 400;

const READ_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

/**
 * What an image's first bytes say it is, or undefined for anything else.
 * These are the four kinds OpenAI's vision models take (PNG, JPEG, WebP and
 * GIF); the extension on the file is not trusted.
 */
export const sniffImage = (bytes) => {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mediaType: 'image/png' };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mediaType: 'image/jpeg' };
  }
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') {
    return { mediaType: 'image/webp' };
  }
  if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('latin1'))) {
    return { mediaType: 'image/gif' };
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
  const reasoningEffort = resolved.reasoningEffort;
  if (reasoningEffort !== undefined && !EFFORTS.includes(reasoningEffort)) {
    throw misconfigured('reasoningEffort', `is ${JSON.stringify(reasoningEffort)}; it takes ${EFFORTS.join(', ')}`);
  }
  // OpenAI's own floor for max_output_tokens is 16.
  const maxOutputTokens = resolved.maxOutputTokens;
  if (maxOutputTokens !== undefined && (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 16)) {
    throw misconfigured('maxOutputTokens', 'has to be a whole number, 16 or more');
  }
  // Zero is a real setting: it turns the tool off for one agent without
  // editing its soul.
  const maxCallsPerDay = resolved.maxCallsPerDay ?? DEFAULTS.maxCallsPerDay;
  if (!Number.isInteger(maxCallsPerDay) || maxCallsPerDay < 0) {
    throw misconfigured('maxCallsPerDay', 'has to be a whole number, 0 or more');
  }
  const timeoutSeconds = resolved.timeoutSeconds ?? DEFAULTS.timeoutSeconds;
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 10 || timeoutSeconds > 1800) {
    throw misconfigured('timeoutSeconds', 'has to be a whole number of seconds from 10 to 1800');
  }
  return { model: model.trim(), reasoningEffort, maxOutputTokens, maxCallsPerDay, timeoutSeconds };
};

/**
 * The per-agent, per-day allowance, kept in the process, like web.search's
 * and image.generate's: a restart forgives the count. Its job is to stop a
 * runaway loop inside one daemon's lifetime.
 */
const createDailyAllowance = () => {
  const used = new Map();
  return (agentId, limit, now) => {
    const day = now.toISOString().slice(0, 10);
    const entry = used.get(agentId);
    const count = entry?.day === day ? entry.count : 0;
    if (count >= limit) {
      throw new Error(
        `Agent ${agentId} has used its ${limit} ${OPENAI_ASK_TOOL_NAME} calls for today (UTC). `
        + `Raise maxCallsPerDay under plugins["${PLUGIN_NAME}"], or wait for the count to reset at midnight UTC.`,
      );
    }
    // Counted before the request and never refunded: a call OpenAI failed
    // may still have been billed, and a cap that refunds failures is no cap
    // on a loop that fails.
    used.set(agentId, { day, count: count + 1 });
  };
};

const clip = (text) => (text.length > MAX_ERROR_TEXT ? `${text.slice(0, MAX_ERROR_TEXT)}…` : text);

/** The images list as the agent gave it, checked before anything is read. */
const imagePaths = (images) => {
  if (images === undefined) {
    return [];
  }
  if (!Array.isArray(images)) {
    throw new Error('openai.ask: "images" is a list of paths to images in your workspace.');
  }
  if (images.length > MAX_IMAGES) {
    throw new Error(`openai.ask sends at most ${MAX_IMAGES} images in one call; this one had ${images.length}.`);
  }
  for (const entry of images) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new Error('openai.ask: each entry in "images" is a path to an image in your workspace, absolute or relative to it.');
    }
  }
  return images;
};

/** Read at most `limit` bytes from an open file. */
const readUpTo = async (handle, limit) => {
  const buffer = Buffer.alloc(limit);
  let total = 0;
  while (total < limit) {
    const { bytesRead } = await handle.read(buffer, total, limit - total, total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return buffer.subarray(0, total);
};

/**
 * One image from the agent's workspace, or a refusal naming the path. The
 * path is resolved to a real one inside the workspace (a symlink out of it
 * is refused, not followed), checked against what Stratus protects (by name,
 * and by inode for a protected file, so a hard link to one is refused too),
 * opened without following a link, and checked to be what was resolved,
 * with tool-fs's own containment rules.
 */
const readImage = async (workspace, requested, guard) => {
  let resolved;
  try {
    resolved = await resolveWithinRoots([workspace], requested);
  } catch (error) {
    if (error instanceof PathOutsideRootError) {
      throw new Error(`Refusing ${requested}: it is outside this agent's workspace, and openai.ask sends only images from the workspace.`);
    }
    if (error?.code === 'ENOENT') {
      throw new Error(`${requested} doesn't exist in this agent's workspace.`);
    }
    throw error;
  }
  if (resolved.kind !== 'file') {
    throw new Error(`${requested} isn't a file, so it can't be sent as an image.`);
  }
  // A protected path inside the workspace stays protected: workspace
  // containment is not the only rule, as it isn't for fs.read or video.read.
  const protectedMatch = await guard(resolved.path, resolved.identity);
  if (protectedMatch !== undefined) {
    throw new Error(`Refusing ${requested}: it is inside ${protectedMatch}, which Stratus keeps from every agent whatever its roots allow.`);
  }
  const handle = await openContained(resolved, READ_FLAGS);
  let bytes;
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error(`${requested} isn't a file, so it can't be sent as an image.`);
    }
    if (info.size > MAX_IMAGE_BYTES) {
      throw new Error(`${requested} is ${info.size} bytes; openai.ask sends images up to ${MAX_IMAGE_BYTES} bytes (10 MB). Make it smaller first.`);
    }
    // One byte past the size the stat gave, so a file that grew since is
    // caught rather than sent cut.
    bytes = await readUpTo(handle, info.size + 1);
    if (bytes.length > info.size) {
      throw new Error(`${requested} changed while it was being read, so it was not sent. Try again once it's written.`);
    }
  } finally {
    await handle.close();
  }
  const kind = sniffImage(bytes);
  if (kind === undefined) {
    throw new Error(`${requested} isn't a PNG, JPEG, WebP or GIF image, so it was not sent.`);
  }
  return { type: 'input_image', image_url: `data:${kind.mediaType};base64,${bytes.toString('base64')}` };
};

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
const failure = (response, text, key, model) => {
  const { status } = response;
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
  const type = typeof error?.type === 'string' ? error.type : undefined;
  const said = message ? `: ${message}` : '.';
  if (status === 401) {
    return new Error(
      `OpenAI refused the key in ${CREDENTIAL_NAME} (401)${said} `
      + `Check the key in the OpenAI dashboard, then store it again with \`stratus credential set ${CREDENTIAL_NAME}\`.`,
    );
  }
  if (status === 429 && (code === 'insufficient_quota' || type === 'insufficient_quota')) {
    return new Error(
      `OpenAI says this account is out of credit (insufficient_quota)${said} `
      + 'Retrying won\'t help: add credit or raise the limit in the OpenAI dashboard.',
    );
  }
  if (status === 429) {
    const wait = Number(response.headers.get('retry-after'));
    const asks = Number.isFinite(wait) && wait > 0 ? `; it asks to wait ${wait} s` : '';
    return new Error(`OpenAI is rate-limiting this key (429${code ? `, ${code}` : ''})${asks}${said} Wait, then try again.`);
  }
  if (code === 'model_not_found' || status === 404 || (status === 403 && /model/i.test(message))) {
    return new Error(
      `This OpenAI account can't use ${model} (${status}${code ? `, ${code}` : ''})${said} `
      + `Set "model" under plugins["${PLUGIN_NAME}"] to a model the account has, or get access to this one from OpenAI.`,
    );
  }
  if (status >= 500) {
    return new Error(`OpenAI had a server error (${status})${message ? `: ${message}` : ''}. Try again in a moment.`);
  }
  return new Error(`OpenAI answered ${status}${code ? ` (${code})` : ''}: ${message || scrub(text) || 'no detail given.'}`);
};

/**
 * The answer's text. A model that labels its messages marks the last one
 * `final_answer` and anything before it `commentary`; only the final answer
 * is returned then. Otherwise every message's text, in order.
 */
const answerOf = (output) => {
  const messages = Array.isArray(output) ? output.filter((item) => item?.type === 'message') : [];
  const finals = messages.filter((item) => item.phase === 'final_answer');
  const chosen = finals.length > 0 ? finals : messages;
  const parts = chosen.flatMap((item) => (Array.isArray(item.content) ? item.content : []));
  const text = parts
    .filter((part) => part?.type === 'output_text' && typeof part.text === 'string' && part.text !== '')
    .map((part) => part.text)
    .join('\n\n');
  const refusal = parts
    .filter((part) => part?.type === 'refusal' && typeof part.refusal === 'string')
    .map((part) => part.refusal)
    .join(' ');
  return { text, refusal };
};

const tokens = (usage) => ({
  inputTokens: Number.isInteger(usage?.input_tokens) ? usage.input_tokens : undefined,
  outputTokens: Number.isInteger(usage?.output_tokens) ? usage.output_tokens : undefined,
  reasoningTokens: Number.isInteger(usage?.output_tokens_details?.reasoning_tokens) ? usage.output_tokens_details.reasoning_tokens : undefined,
});

/**
 * openai.ask. `options` are what setup hands over from the plugin context
 * (workspaces, credentials, protectedPaths, log), plus seams for tests:
 * `fetch`, `now`, `endpoint`, `maxBytes` and `timeoutMs`.
 */
export const createOpenAIAskTool = (config = {}, options = {}) => {
  const { workspaces, credentials, protectedPaths, log } = options;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = options.now ?? (() => new Date());
  const endpoint = options.endpoint ?? RESPONSES_ENDPOINT;
  const maxBytes = options.maxBytes ?? MAX_ANSWER_BYTES;
  const consume = createDailyAllowance();

  return {
    name: OPENAI_ASK_TOOL_NAME,
    activity: 'asking an OpenAI model',
    description:
      'Ask an OpenAI model (GPT-6.3 Astra unless the operator set another) and get its text answer. Use it for a '
      + 'second opinion or a job that model is good at, such as critiquing a layout you rendered (pass the PNG in images) '
      + 'or writing code. It sees only what you send in this call, the prompt and up to '
      + `${MAX_IMAGES} images from your workspace (PNG, JPEG, WebP or GIF), never this conversation, so put everything it `
      + 'needs in the prompt. Each call is billed to the operator\'s OpenAI account and counts against a daily limit.',
    risk: 'safe',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The question or job, with all the context the model needs.' },
        images: {
          type: 'array',
          items: { type: 'string' },
          maxItems: MAX_IMAGES,
          description: `Up to ${MAX_IMAGES} images to send with the prompt: paths in your workspace, absolute or relative to it.`,
        },
      },
      required: ['prompt'],
    },
    async execute(input, session, context = {}) {
      const prompt = typeof input?.prompt === 'string' ? input.prompt.trim() : '';
      if (!prompt) {
        throw new Error('openai.ask needs "prompt": the question or job for the model.');
      }
      const paths = imagePaths(input?.images);
      const agentId = session.agent.id;
      const settings = settingsFor(config, agentId);
      if (credentials === undefined) {
        throw new Error(`No credential store is configured, so ${CREDENTIAL_NAME} cannot be resolved. Run \`stratus credential set ${CREDENTIAL_NAME}\` and restart the daemon.`);
      }
      const stored = await credentials.resolve(session.agent, CREDENTIAL_NAME);
      const key = typeof stored === 'string' ? stored.trim() : '';
      if (!key) {
        throw new Error(`${CREDENTIAL_NAME} is empty for this agent. Store an OpenAI API key with \`stratus credential set ${CREDENTIAL_NAME}\`.`);
      }

      // Every image is read and checked before anything is spent, so a bad
      // path fails the call without a billed request.
      const images = [];
      if (paths.length > 0) {
        if (typeof workspaces?.forAgent !== 'function') {
          throw new Error('This Stratus host gives agents no workspace, so openai.ask has nowhere to read an image from.');
        }
        const workspace = workspaces.forAgent(agentId);
        if ((await canonicalRoots([workspace])).length === 0) {
          throw new Error(`This agent's workspace doesn't exist yet (${workspace}), so there is no image in it to send.`);
        }
        // What the host protects right now, read once for the call.
        const guard = await protectedPathGuard(protectedPaths);
        for (const requested of paths) {
          images.push(await readImage(workspace, requested, guard));
        }
      }
      consume(agentId, settings.maxCallsPerDay, now());

      const timeoutMs = options.timeoutMs ?? settings.timeoutSeconds * 1000;
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
      let response;
      let text;
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            model: settings.model,
            input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }, ...images] }],
            ...(settings.reasoningEffort !== undefined ? { reasoning: { effort: settings.reasoningEffort } } : {}),
            ...(settings.maxOutputTokens !== undefined ? { max_output_tokens: settings.maxOutputTokens } : {}),
            // OpenAI keeps a response for 30 days unless told not to, so a
            // later call can build on it. Nothing here does, so it isn't kept.
            store: false,
            // OpenAI asks for a stable per-user id so abuse is traced to one
            // user rather than the whole account. A hash of the agent id
            // says which agent without naming it or the person it serves.
            safety_identifier: createHash('sha256').update(`stratus-agent:${agentId}`).digest('hex'),
          }),
          signal,
        });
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
      if (response.status !== 200) {
        throw failure(response, text, key, settings.model);
      }

      let answer;
      try {
        answer = JSON.parse(text);
      } catch {
        throw new Error('OpenAI answered 200 with something that is not JSON, so there is no answer to give.');
      }
      const model = typeof answer?.model === 'string' && answer.model !== '' ? answer.model : settings.model;
      if (answer?.status === 'failed') {
        const code = typeof answer.error?.code === 'string' ? ` (${answer.error.code})` : '';
        const message = typeof answer.error?.message === 'string' ? clip(answer.error.message) : 'no detail given.';
        throw new Error(`OpenAI could not finish the answer${code}: ${message}`);
      }
      const { text: reply, refusal } = answerOf(answer?.output);
      const incomplete = answer?.status === 'incomplete'
        ? (typeof answer.incomplete_details?.reason === 'string' ? answer.incomplete_details.reason : 'unknown')
        : undefined;
      const usage = tokens(answer?.usage);
      // That a call was made, for whom, and how big. Never the prompt or
      // the answer, which are user content.
      const counted = usage.inputTokens !== undefined && usage.outputTokens !== undefined
        ? `, ${usage.inputTokens} in / ${usage.outputTokens} out tokens`
        : '';
      log?.(`${OPENAI_ASK_TOOL_NAME} for ${agentId}: ${model}, ${images.length} images, ${incomplete === undefined ? (answer?.status ?? 'no status') : `incomplete (${incomplete})`}${counted}`);

      if (reply === '') {
        if (refusal !== '') {
          throw new Error(`${model} declined to answer: ${clip(refusal)}`);
        }
        if (incomplete !== undefined) {
          throw new Error(
            `${model} stopped before it wrote any text (${incomplete}). `
            + (incomplete === 'max_output_tokens'
              ? `Its thinking used the whole output allowance: raise maxOutputTokens under plugins["${PLUGIN_NAME}"], or lower reasoningEffort.`
              : 'Try again, or change the prompt.'),
          );
        }
        throw new Error('OpenAI answered without any text.');
      }

      const definedUsage = Object.fromEntries(Object.entries(usage).filter(([, value]) => value !== undefined));
      return {
        text: reply,
        model,
        images: images.length,
        ...(incomplete !== undefined ? { incomplete } : {}),
        ...(Object.keys(definedUsage).length > 0 ? { usage: definedUsage } : {}),
      };
    },
  };
};

export const createPlugin = (config = {}) => ({
  name: 'openai-ask',
  setup(context) {
    context.tools.register(createOpenAIAskTool(config, {
      workspaces: context.workspaces,
      credentials: context.credentials,
      protectedPaths: context.protectedPaths,
      log: context.log,
    }));
  },
});
