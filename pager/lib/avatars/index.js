/**
 * Every agent's avatar bitmaps, fetched and converted by the plugin.
 *
 * Sources are fetched at start and on every roster reload: an https:// or
 * http:// URL, or an absolute path, at most 5 MB, within 10 s, and only a
 * PNG, JPEG, WebP or GIF (its first frame). The source bytes and each
 * converted bitmap are cached under the plugin's state directory, keyed by
 * the source's SHA-256 with the size, kind and tuning, so an unchanged
 * avatar is converted once. A fetch that fails falls back to the last
 * source that worked for that agent and setting, with a warning; with
 * nothing cached, the agent has no bitmaps and the device draws its tile.
 *
 * `fetch`, `readFile` and `convert` replace their real versions for tests.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile as readFileReal, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { convertAvatar } from './convert.js';

export const FETCH_TIMEOUT_MS = 10_000;
export const MAX_SOURCE_BYTES = 5 * 1024 * 1024;

const sha256 = (...parts) => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest('hex');
};

/** Which of the four formats the bytes are, by their magic, or undefined. */
export const sniffImage = (bytes) => {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))) return 'gif';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return undefined;
};

/**
 * The source's bytes, held to the limits. Rejects with a sentence naming
 * the source and the limit it broke.
 */
export const fetchSource = async (source, { fetch: fetchImpl = globalThis.fetch, readFile = readFileReal, timeoutMs = FETCH_TIMEOUT_MS, maxBytes = MAX_SOURCE_BYTES } = {}) => {
  let bytes;
  if (/^https?:\/\//i.test(source)) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(source, { signal: controller.signal, redirect: 'follow' });
      if (!response.ok) {
        throw new Error(`answered ${response.status}`);
      }
      const declared = Number(response.headers?.get?.('content-length'));
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new Error(`is ${declared} bytes, over the ${maxBytes}-byte limit`);
      }
      const chunks = [];
      let total = 0;
      for await (const chunk of response.body ?? []) {
        total += chunk.length;
        if (total > maxBytes) {
          controller.abort();
          throw new Error(`is over the ${maxBytes}-byte limit`);
        }
        chunks.push(Buffer.from(chunk));
      }
      bytes = Buffer.concat(chunks);
    } catch (error) {
      if (controller.signal.aborted && !/byte limit/.test(error?.message ?? '')) {
        throw new Error(`${source} took longer than ${Math.round(timeoutMs / 1000)} s`);
      }
      throw new Error(`${source} ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      clearTimeout(timer);
    }
  } else {
    const info = await stat(source).catch((error) => {
      throw new Error(`${source} cannot be read (${error.code ?? error.message})`);
    });
    if (info.size > maxBytes) {
      throw new Error(`${source} is ${info.size} bytes, over the ${maxBytes}-byte limit`);
    }
    bytes = await readFile(source);
  }
  if (!sniffImage(bytes)) {
    throw new Error(`${source} is not a PNG, JPEG, WebP or GIF`);
  }
  return bytes;
};

let writes = 0;
const writeAtomic = async (path, data) => {
  writes += 1;
  const temporary = `${path}.${process.pid}.${writes}.tmp`;
  await writeFile(temporary, data, { mode: 0o600 });
  await rename(temporary, path);
};

/**
 * `settingsFor(agentId)` gives `{ epaperAvatar?, avatar?, tuning }`.
 * `stateDirectory` is the host's `PluginStateDirectory`, asked per use; it
 * may be absent (`stratus run`), and then nothing is cached on disk.
 */
export const createAvatars = ({ settingsFor, stateDirectory, warn = () => {}, fetch: fetchImpl, readFile, convert = convertAvatar }) => {
  const disk = stateDirectory !== undefined;
  const dir = () => join(stateDirectory.prepare(), 'avatars');
  const current = new Map(); // agentId -> { kind, source, bytes, sourceHash }
  const converted = new Map(); // cache key -> Buffer, this process
  let index;

  const loadIndex = async () => {
    if (index) return index;
    index = {};
    if (disk) {
      try {
        index = JSON.parse(await readFileReal(join(dir(), 'index.json'), 'utf8'));
      } catch {
        index = {};
      }
    }
    return index;
  };

  const saveIndex = async () => {
    if (!disk) return;
    await mkdir(dir(), { recursive: true, mode: 0o700 });
    await writeAtomic(join(dir(), 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
  };

  const pick = (agentId) => {
    const settings = settingsFor(agentId);
    if (settings.epaperAvatar) return { kind: 'epaper', source: settings.epaperAvatar, tuning: settings.tuning };
    if (settings.avatar) return { kind: 'color', source: settings.avatar, tuning: settings.tuning };
    return undefined;
  };

  /** One agent's source, fetched again; a failure keeps the cached one. Never rejects. */
  const refreshOne = async (agentId) => {
    const chosen = pick(agentId);
    if (!chosen) {
      current.delete(agentId);
      return;
    }
    try {
      const bytes = await fetchSource(chosen.source, { ...(fetchImpl ? { fetch: fetchImpl } : {}), ...(readFile ? { readFile } : {}) });
      const sourceHash = sha256(bytes);
      current.set(agentId, { kind: chosen.kind, source: chosen.source, bytes, sourceHash });
      if (disk) {
        await mkdir(join(dir(), 'sources'), { recursive: true, mode: 0o700 });
        await writeAtomic(join(dir(), 'sources', sourceHash), bytes);
        index[agentId] = { kind: chosen.kind, source: chosen.source, sourceHash };
      }
    } catch (error) {
      const cached = index[agentId];
      const reason = error instanceof Error ? error.message : String(error);
      if (cached && cached.source === chosen.source && cached.kind === chosen.kind && disk) {
        try {
          const bytes = await readFileReal(join(dir(), 'sources', cached.sourceHash));
          current.set(agentId, { kind: cached.kind, source: cached.source, bytes, sourceHash: cached.sourceHash });
          warn(`pager: ${agentId}'s avatar could not be fetched, so the cached one is used: ${reason}`);
          return;
        } catch {
          // Fall through: nothing usable is cached.
        }
      }
      current.delete(agentId);
      warn(`pager: ${agentId}'s avatar could not be fetched and none is cached, so the device draws its tile: ${reason}`);
    }
  };

  /**
   * Fetches every agent's source again, all at once, so one slow host
   * costs the 10 s limit once rather than once per agent. Never rejects.
   */
  const refresh = async (agentIds) => {
    await loadIndex();
    await Promise.all(agentIds.map(refreshOne));
    try {
      await saveIndex();
    } catch (error) {
      warn(`pager: the avatar cache index could not be saved: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  /**
   * `{ bitmaps: { [size]: base64 }, hash }` for the sizes asked, or
   * undefined when the agent has no image. Never rejects: a conversion that
   * fails is warned about and leaves the agent on its tile.
   */
  const bitmapsFor = async (agentId, sizes) => {
    const entry = current.get(agentId);
    if (!entry || sizes.length === 0) {
      return undefined;
    }
    const { tuning } = settingsFor(agentId);
    const tuningKey = JSON.stringify(tuning);
    const hash = sha256(entry.bytes, entry.kind, tuningKey).slice(0, 16);
    const bitmaps = {};
    const missing = [];
    for (const size of sizes) {
      const key = `${entry.sourceHash}-${entry.kind}-${size}-${sha256(tuningKey).slice(0, 12)}`;
      let bitmap = converted.get(key);
      if (!bitmap && disk) {
        bitmap = await readFileReal(join(dir(), 'bitmaps', `${key}.bin`)).catch(() => undefined);
      }
      if (bitmap) {
        converted.set(key, bitmap);
        bitmaps[size] = bitmap.toString('base64');
      } else {
        missing.push({ size, key });
      }
    }
    if (missing.length > 0) {
      try {
        const made = await convert(entry.bytes, { kind: entry.kind, sizes: missing.map(({ size }) => size), tuning });
        for (const { size, key } of missing) {
          const bitmap = made.get(size);
          if (!bitmap) continue;
          converted.set(key, bitmap);
          bitmaps[size] = bitmap.toString('base64');
          if (disk) {
            await mkdir(join(dir(), 'bitmaps'), { recursive: true, mode: 0o700 });
            await writeAtomic(join(dir(), 'bitmaps', `${key}.bin`), bitmap);
          }
        }
      } catch (error) {
        warn(`pager: ${agentId}'s avatar could not be converted: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return Object.keys(bitmaps).length > 0 ? { bitmaps, hash } : undefined;
  };

  /**
   * What an agent's avatar is after the last refresh, for the start-up log:
   * `e-paper art`, `image`, `none configured`, or `failed` (the warning
   * above says why).
   */
  const describe = (agentId) => {
    const entry = current.get(agentId);
    if (entry) return entry.kind === 'epaper' ? 'e-paper art' : 'image';
    return pick(agentId) ? 'failed' : 'none configured';
  };

  return { refresh, bitmapsFor, describe };
};
