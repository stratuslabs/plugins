/**
 * The WebSocket server devices connect to, at ws://<host>:<port>/v1/device.
 *
 * A device proves itself in the upgrade request, before any WebSocket
 * exists: `Authorization: Bearer <token>` and `X-Pager-Device: <id>`. The
 * config holds only each token's SHA-256, compared in constant time, and an
 * unknown device id costs the same comparison as a known one. A bad pair is
 * answered 401; an address that fails too often in a minute is answered
 * 429 until the minute is up.
 *
 * Every 20 s each socket is pinged, and one that did not answer the last
 * ping is closed, so a device that lost Wi-Fi does not hold its slot.
 *
 * Plain ws:// on purpose for v1: see the README on putting a TLS proxy in
 * front for anything beyond the local network. Behind a proxy on this
 * machine every socket comes from loopback, so `trustProxy` counts failures
 * against the address the proxy forwards instead (see clientAddress).
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { WebSocketServer } from 'ws';

export const DEVICE_PATH = '/v1/device';
export const PING_INTERVAL_MS = 20_000;
/** Far bigger than any frame v1 sends a plugin: the device's audio frames are 640 bytes (20 ms). */
export const MAX_FRAME_BYTES = 256 * 1024;
export const FAILURE_LIMIT = 10;
export const FAILURE_WINDOW_MS = 60_000;

export const tokenHash = (token) => createHash('sha256').update(String(token), 'utf8').digest('hex');

const ZERO_HASH = Buffer.alloc(32);

/** The device a token proves, or undefined. Constant time in the token and the device's existence. */
export const authenticate = (devices, deviceId, token) => {
  const device = typeof deviceId === 'string' ? devices.get(deviceId) : undefined;
  const expected = device ? Buffer.from(device.tokenSha256, 'hex') : ZERO_HASH;
  const actual = createHash('sha256').update(typeof token === 'string' ? token : '', 'utf8').digest();
  const same = timingSafeEqual(expected, actual);
  return device !== undefined && same && typeof token === 'string' && token.length > 0 ? device : undefined;
};

const isLoopback = (address) => address === '::1' || /^(::ffff:)?127\./.test(address);

/**
 * Who a connection is from, for the failure limit and the log.
 *
 * Normally the socket's own address. With `trustProxy`, a socket from this
 * machine (a TLS proxy such as `tailscale serve` or Funnel) is taken to be
 * that proxy, so the client is the last `X-Forwarded-For` entry: the one the
 * proxy added, not any the client sent ahead of it. The header is ignored
 * from any other machine, and when it is missing or not an address.
 */
export const clientAddress = (socketAddress, forwardedFor, trustProxy) => {
  const socket = socketAddress ?? 'unknown';
  if (!trustProxy || !isLoopback(socket) || typeof forwardedFor !== 'string') {
    return socket;
  }
  const last = forwardedFor.split(',').at(-1).trim();
  return isIP(last) ? last : socket;
};

/** Failures per remote address, forgotten a window after the first. */
export const createFailureLimiter = ({ limit = FAILURE_LIMIT, windowMs = FAILURE_WINDOW_MS, now = Date.now } = {}) => {
  const failures = new Map();
  const live = (address) => {
    const entry = failures.get(address);
    if (entry && now() - entry.since >= windowMs) {
      failures.delete(address);
      return undefined;
    }
    return entry;
  };
  return {
    blocked: (address) => (live(address)?.count ?? 0) >= limit,
    fail: (address) => {
      const entry = live(address) ?? { count: 0, since: now() };
      entry.count += 1;
      failures.set(address, entry);
      // Bounded: a flood from many addresses can't grow this forever.
      if (failures.size > 10_000) {
        failures.delete(failures.keys().next().value);
      }
    },
  };
};

const refuse = (socket, status, text) => {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
  socket.destroy();
};

/**
 * `onConnection(device, socket, remoteAddress)` gets each authenticated
 * socket. Resolves `start()` once listening, with the bound port.
 */
export const createPagerServer = ({ host, port, devices, onConnection, warn = () => {}, trustProxy = false, pingIntervalMs = PING_INTERVAL_MS, limiter = createFailureLimiter() }) => {
  const http = createServer((request, response) => {
    response.writeHead(426, { 'content-type': 'text/plain', upgrade: 'websocket' });
    response.end(`Connect a pager with a WebSocket to ${DEVICE_PATH}.\n`);
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  const alive = new WeakMap();

  http.on('upgrade', (request, socket, head) => {
    socket.on('error', () => {});
    const remote = clientAddress(request.socket.remoteAddress, request.headers['x-forwarded-for'], trustProxy);
    let path;
    try {
      path = new URL(request.url ?? '/', 'http://pager').pathname;
    } catch {
      path = '';
    }
    if (path !== DEVICE_PATH) {
      refuse(socket, 404, 'Not Found');
      return;
    }
    if (limiter.blocked(remote)) {
      refuse(socket, 429, 'Too Many Requests');
      return;
    }
    const bearer = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.authorization ?? '')?.[1];
    const deviceId = request.headers['x-pager-device'];
    const device = authenticate(devices, Array.isArray(deviceId) ? undefined : deviceId, bearer);
    if (!device) {
      limiter.fail(remote);
      warn(`pager: refused a device connection from ${remote}: unknown device or wrong token`);
      refuse(socket, 401, 'Unauthorized');
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      alive.set(ws, true);
      ws.on('pong', () => alive.set(ws, true));
      onConnection(device, ws, remote);
    });
  });

  const pinger = setInterval(() => {
    for (const ws of wss.clients) {
      if (alive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      try {
        ws.ping();
      } catch {
        ws.terminate();
      }
    }
  }, pingIntervalMs);
  pinger.unref?.();

  return {
    start: () => new Promise((resolve, reject) => {
      const onError = (error) => reject(error);
      http.once('error', onError);
      http.listen(port, host, () => {
        http.off('error', onError);
        resolve({ port: http.address().port });
      });
    }),
    stop: async () => {
      clearInterval(pinger);
      for (const ws of wss.clients) {
        ws.terminate();
      }
      await new Promise((resolve) => wss.close(() => resolve()));
      await new Promise((resolve) => {
        if (!http.listening) {
          resolve();
          return;
        }
        http.close(() => resolve());
        http.closeAllConnections?.();
      });
    },
  };
};
