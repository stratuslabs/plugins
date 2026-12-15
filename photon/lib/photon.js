/**
 * One agent's Photon 2.0 project: the REST calls the plugin makes
 * (`@photon-ai/api`) and the project's event stream (Socket.IO). Every
 * call is scoped to the project by its id, with the project API key as a
 * bearer token. Nothing here logs, and no error carries the key.
 *
 * The event stream doesn't reconnect by itself: when the connection drops
 * the stream ends with an error, and lib/intake.js opens a new one from
 * the last event it handed over. That keeps one reconnect loop, with the
 * read position in one place.
 */

export const API = 'https://api.photon.codes';
// The event API version the plugin reads. A preview: payloads can gain
// fields, which are ignored.
export const API_VERSION = '2026-07-01';

/**
 * The most pages of shared-line assignments read at once: 2,000 people at
 * 200 a page, well past what a project's seats allow.
 */
export const ASSIGNMENT_PAGES = 10;

/** Photon turned the credentials down: retrying the same ones won't help. */
export class PhotonRefused extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'PhotonRefused';
    this.status = status;
  }
}

/** The event stream hit an error Photon says retrying won't fix. */
export class PhotonStopped extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'PhotonStopped';
    this.code = code;
  }
}

/** Photon's error, or the transport's, in a sentence that never quotes the key. */
const reasonOf = (error, apiKey) => {
  const code = typeof error?.body?.code === 'string' ? error.body.code : undefined;
  const status = Number.isInteger(error?.status) ? error.status : undefined;
  const said = [status, code].filter((part) => part !== undefined).join(' ');
  const text = said.length > 0 ? said : (error?.message ?? String(error));
  return apiKey ? text.split(apiKey).join('[key]') : text;
};

const refusedOrThrown = (error, apiKey) => {
  if (error?.status === 401 || error?.status === 403) {
    return new PhotonRefused(`Photon refused the API key for this project (${reasonOf(error, apiKey)})`, error.status);
  }
  const wrapped = new Error(`Photon: ${reasonOf(error, apiKey)}`);
  wrapped.status = error?.status;
  wrapped.code = error?.body?.code;
  return wrapped;
};

/**
 * The project's event stream from `startSeq` (0: from now on; a saved
 * cursor: everything after it Photon still keeps). `started` resolves
 * with the cursor Photon acknowledged. Iterating yields `{ event, seq }`
 * in order, and throws when the connection ends: `PhotonStopped` for a
 * fatal error Photon says won't clear by retrying, otherwise an error
 * the caller reconnects after (with `retryAfterMs` when Photon named a
 * wait). `close()` ends it quietly.
 */
const openEvents = ({ io, projectId, apiKey, startSeq }) => {
  const socket = io(API, {
    path: `/v1/projects/${projectId}/events/ws`,
    addTrailingSlash: false,
    transports: ['websocket'],
    extraHeaders: { Authorization: `Bearer ${apiKey}` },
    autoConnect: false,
    reconnection: false,
  });
  const queue = [];
  let ended;
  let wake = () => {};
  let settleStart;
  const started = new Promise((resolve, reject) => {
    settleStart = { resolve, reject };
  });
  // A failed start is also how iteration ends; don't let it go unhandled
  // when nobody awaits `started`.
  started.catch(() => {});
  let acknowledged = false;

  const end = (error) => {
    if (ended !== undefined) {
      return;
    }
    ended = { error };
    if (!acknowledged) {
      settleStart.reject(error ?? new Error('the event stream closed before Photon took the subscription'));
    }
    socket.removeAllListeners?.();
    socket.disconnect();
    wake();
  };

  const failureOf = (problem, fallback) => {
    const code = typeof problem?.code === 'string' ? problem.code : 'unknown';
    const said = typeof problem?.message === 'string' ? `: ${problem.message.slice(0, 200)}` : '';
    if (problem?.fatal === true && problem?.retryable === false) {
      return new PhotonStopped(`Photon stopped the event stream (${code}${said})`, code);
    }
    const error = new Error(`${fallback} (${code}${said})`);
    error.code = code;
    if (Number.isSafeInteger(problem?.retryAfterMs) && problem.retryAfterMs >= 0) {
      error.retryAfterMs = problem.retryAfterMs;
    }
    return error;
  };

  socket.on('connect', () => {
    socket.emit('subscribe', { startSeq, apiVersion: API_VERSION }, (answer) => {
      if (answer?.ok === true) {
        acknowledged = true;
        settleStart.resolve(Number.isSafeInteger(answer.startSeq) && answer.startSeq >= 0 ? answer.startSeq : startSeq);
        return;
      }
      end(failureOf(answer?.error, 'Photon turned down the event subscription'));
    });
  });
  socket.on('delivery', (event, metadata) => {
    if (ended !== undefined || !Number.isSafeInteger(metadata?.seq) || metadata.seq < 0) {
      return;
    }
    queue.push({ event, seq: metadata.seq });
    wake();
  });
  socket.on('delivery_error', (problem) => {
    if (problem?.fatal === true) {
      end(failureOf(problem, 'Photon ended the event stream'));
    }
  });
  socket.on('connect_error', (error) => {
    end(new Error(`could not connect to Photon's event stream: ${reasonOf(error, apiKey)}`));
  });
  socket.on('disconnect', (reason) => {
    end(new Error(`Photon closed the event stream (${typeof reason === 'string' ? reason : 'no reason given'})`));
  });
  socket.connect();

  return {
    started,
    async close() {
      if (ended === undefined) {
        ended = { error: undefined };
        if (!acknowledged) {
          settleStart.reject(new Error('the event stream was closed'));
        }
        socket.removeAllListeners?.();
        socket.disconnect();
        wake();
      }
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (queue.length > 0) {
          yield queue.shift();
          continue;
        }
        if (ended !== undefined) {
          if (ended.error) {
            throw ended.error;
          }
          return;
        }
        await new Promise((resolve) => {
          wake = resolve;
        });
      }
    },
  };
};

/**
 * A client for one project. `fetch`, `io` and `retry` are for tests:
 * by default the API client's own fetch and retries, and socket.io-client.
 */
export const createPhotonClient = async ({ projectId, apiKey, fetch, io, retry }) => {
  const { Photon } = await import('@photon-ai/api');
  const photon = new Photon({
    headers: { Authorization: `Bearer ${apiKey}` },
    telemetry: false,
    userAgent: 'stratus-plugin-photon',
    ...(fetch ? { fetch } : {}),
    ...(retry === undefined ? {} : { retry }),
  });
  const connect = io ?? (await import('socket.io-client')).io;
  const id = projectId;
  const call = async (run) => {
    try {
      return await run();
    } catch (error) {
      throw refusedOrThrown(error, apiKey);
    }
  };

  return {
    /** Throws `PhotonRefused` when the key doesn't open the project. */
    check: () => call(() => photon.projects.get({ path: { projectId: id } })),
    /** Sends `content` into a space as `senderId`, once per `key`. */
    send: ({ spaceId, senderId, content, parentMessageId, key }) => call(() => photon.projects.sendMessage({
      path: { id },
      headers: { idempotencyKey: key },
      body: { spaceId, senderId, ...(parentMessageId === undefined ? {} : { parentMessageId }), content },
    })),
    markRead: ({ spaceId, actorId }) => call(() => photon.projects.markSpaceRead({
      path: { id, spaceId },
      ...(actorId === undefined ? {} : { query: { actorId } }),
    })),
    /** Uploads a file; resolves with the attachment, whose `id` a message then carries. */
    upload: ({ name, type, data, key }) => call(() => photon.projects.uploadAttachment({
      path: { id },
      headers: { idempotencyKey: key },
      body: new File([data], name, { type: type || 'application/octet-stream' }),
    })),
    /** An attachment's description: `contentType`, `sizeBytes`, `filename`. */
    attachment: (attachmentId) => call(() => photon.projects.getAttachment({ path: { id, attachmentId } })),
    /** An attachment's bytes; `signal` ending abandons the download. */
    download: (attachmentId, { signal } = {}) => call(async () => Buffer.from(await (await photon.projects.downloadAttachment(
      { path: { id, attachmentId } },
      ...(signal ? [{ signal }] : []),
    )).arrayBuffer())),
    message: (messageId) => call(() => photon.projects.getMessage({ path: { id, messageId } })),
    /**
     * The newest messages of a space as `userId` (the agent) sees them,
     * newest first, a page of up to 100; the caller picks out the person's.
     */
    recent: ({ spaceId, userId }) => call(async () => (await photon.projects.listMessages({
      path: { id },
      query: { spaceId, perspectiveUserId: userId, pageSize: 100 },
    }))?.items ?? []),
    /**
     * The project's agent user on iMessage, the one its line texts as, or
     * undefined: the oldest users first, since the line's comes with it.
     */
    agentUser: () => call(async () => ((await photon.projects.listUsers({
      path: { id },
      query: { platform: 'imessage', order: 'asc', pageSize: 100 },
    }))?.items ?? []).find((user) => user?.kind === 'agent')?.id),
    /**
     * Who is on which number of a shared line: each assignment's person
     * (`handle`, as Photon has it) and the pool number they text the agent
     * on (`line`), released ones included so a caller can leave them out.
     * Every page, up to `ASSIGNMENT_PAGES` of them. Needs platforms:read: a
     * key without it is refused (`PhotonRefused`).
     */
    assignments: () => call(async () => {
      const found = [];
      let pageToken;
      for (let page = 0; page < ASSIGNMENT_PAGES; page += 1) {
        const result = await photon.projects.platforms.imessage.assignments.list({
          path: { projectId: id },
          query: { pageSize: 200, ...(pageToken === undefined ? {} : { pageToken }) },
        });
        for (const row of result?.assignments ?? []) {
          found.push({ handle: row?.handle, line: row?.assignedPhoneNumber, released: typeof row?.releasedAt === 'string' && row.releasedAt.length > 0 });
        }
        pageToken = typeof result?.nextPageToken === 'string' && result.nextPageToken.length > 0 ? result.nextPageToken : undefined;
        if (pageToken === undefined) {
          break;
        }
      }
      return found;
    }),
    userFor: (handle) => call(() => photon.projects.createOrGetUser({ path: { id }, body: { handle, platform: 'imessage' } })),
    spaceWith: (participantIds) => call(() => photon.projects.createOrGetSpace({ path: { id }, body: { participantIds, platform: 'imessage' } })),
    events: ({ startSeq }) => openEvents({ io: connect, projectId: id, apiKey, startSeq }),
  };
};
