import http from 'node:http';
import net from 'node:net';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const env = process.env;
const HOST = env.HOST || '127.0.0.1';
const PORT = Number(env.PORT || 8787);
const API_KEY = env.API_KEY || 'local';
const PUBLIC_WS = env.PUBLIC_WS || `ws://127.0.0.1:${PORT}`;
const WORKER_IMAGE = env.WORKER_IMAGE || 'chromedp/headless-shell:latest';
const WORKER_CDP_PORT = Number(env.WORKER_CDP_PORT || 9222);
const WORKER_MEMORY = env.WORKER_MEMORY || '2g';
const MAX_SESSIONS = Number(env.MAX_SESSIONS || 4);
const DEFAULT_TIMEOUT = Number(env.DEFAULT_TIMEOUT || 3600);

const loopback = HOST === 'localhost' || HOST === '::1' || (net.isIPv4(HOST) && HOST.startsWith('127.'));
if (!loopback && API_KEY === 'local') {
  console.error('Refusing to start: set API_KEY before binding HOST to a non-loopback address.');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();
const same = (a, b) => {
  const x = Buffer.from(String(a ?? '')), y = Buffer.from(String(b ?? ''));
  return x.length === y.length && timingSafeEqual(x, y);
};

// Blocks DNS rebinding: a rebound page always sends its own domain name as Host, so IP literals are safe.
const HOSTNAMES = new Set(['localhost', HOST.toLowerCase(), new URL(PUBLIC_WS).hostname]);
const trustedHost = (req) => {
  const name = /^(\[[0-9a-f:.]+\]|[^:@/?#\\]+)(:\d+)?$/i.exec(req.headers.host ?? '')?.[1].toLowerCase();
  return name !== undefined && (HOSTNAMES.has(name) || net.isIP(name.replace(/^\[|\]$/g, '')) !== 0);
};

// ---- 1. Runner -------------------------------------------------------------

const run = promisify(execFile);
const docker = async (...args) => (await run('docker', args, { windowsHide: true })).stdout;

const getJson = (url) => new Promise((resolve, reject) => {
  const req = http.get(url, { timeout: 2000 }, (res) => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { body += c; });
    res.on('error', reject);
    res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', reject);
});

const runner = {
  async start(id) {
    const name = `bapi-${id}`;
    try {
      await docker('run', '-d', '--rm', '--init', '--name', name, '--label', `bapi.session=${id}`,
        '--memory', WORKER_MEMORY, '--shm-size', '1g', '-p', `127.0.0.1::${WORKER_CDP_PORT}`, WORKER_IMAGE);
      const mapped = (await docker('port', name, `${WORKER_CDP_PORT}/tcp`)).split('\n')[0].trim();
      const port = Number(mapped.slice(mapped.lastIndexOf(':') + 1));
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        try {
          const v = await getJson(`http://127.0.0.1:${port}/json/version`);
          return { port, wsPath: new URL(v.webSocketDebuggerUrl).pathname };
        } catch { await sleep(250); }
      }
      throw new Error(`browser not reachable on CDP port ${WORKER_CDP_PORT} within 30 s`);
    } catch (err) {
      await runner.stop(id);
      throw err;
    }
  },
  async stop(id) {
    try { await docker('rm', '-f', `bapi-${id}`); } catch { /* already gone */ }
  },
  async cleanup() {
    const ids = (await docker('ps', '-aq', '--filter', 'label=bapi.session')).split(/\s+/).filter(Boolean);
    await Promise.all(ids.map((c) => docker('rm', '-f', c).catch(() => {})));
  },
};

// ---- 2. Sessions -----------------------------------------------------------

const sessions = new Map();

const PUBLIC = ['id', 'projectId', 'status', 'createdAt', 'startedAt', 'updatedAt', 'endedAt', 'expiresAt',
  'keepAlive', 'region', 'userMetadata', 'proxyBytes'];
const pub = (s) => Object.fromEntries(PUBLIC.map((k) => [k, s[k]]));
const running = () => [...sessions.values()].filter((s) => s.status === 'RUNNING');

function newSession({ timeout = DEFAULT_TIMEOUT, userMetadata }) {
  const t = now();
  const seconds = Math.min(21600, Math.max(60, timeout));
  const s = {
    id: randomUUID(), projectId: 'local', status: 'RUNNING', createdAt: t, startedAt: t, updatedAt: t,
    endedAt: null, expiresAt: new Date(Date.now() + seconds * 1000).toISOString(), keepAlive: false,
    region: 'local', userMetadata: userMetadata ?? {}, proxyBytes: 0,
    signingKey: randomBytes(24).toString('base64url'), port: null, wsPath: null, sockets: new Set(),
  };
  sessions.set(s.id, s);
  return s;
}

async function end(id, status) {
  const s = sessions.get(id);
  if (!s || s.status !== 'RUNNING') return s;
  s.status = status;
  s.endedAt = s.updatedAt = now();
  for (const socket of s.sockets) socket.destroy();
  s.sockets.clear();
  const ended = [...sessions.values()].filter((x) => x.status !== 'RUNNING')
    .sort((a, b) => a.endedAt.localeCompare(b.endedAt));
  for (const old of ended.slice(0, Math.max(0, ended.length - 200))) sessions.delete(old.id);
  await runner.stop(id);
  return s;
}

setInterval(() => {
  for (const s of running()) if (Date.parse(s.expiresAt) <= Date.now()) end(s.id, 'TIMED_OUT');
}, 10_000).unref();

// ---- 3. HTTP routes --------------------------------------------------------

class HttpError extends Error {
  constructor(statusCode, message) { super(message); this.statusCode = statusCode; }
}

const send = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const authed = (req) =>
  same(req.headers['x-bb-api-key'], API_KEY) || same(req.headers.authorization, `Bearer ${API_KEY}`);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const readBody = (req) => new Promise((resolve, reject) => {
  const chunks = [];
  let size = 0;
  req.on('data', (c) => {
    size += c.length;
    if (size > 65536) reject(new HttpError(413, 'Body exceeds 64 KB'));
    else chunks.push(c);
  });
  req.on('error', reject);
  req.on('end', () => {
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text.trim()) return resolve({});
    let body;
    try { body = JSON.parse(text); } catch { return reject(new HttpError(400, 'Body is not valid JSON')); }
    if (!isObject(body)) return reject(new HttpError(400, 'Body must be a JSON object'));
    resolve(body);
  });
});

async function createSession(body) {
  const timeout = body.timeout ?? undefined;
  const userMetadata = body.userMetadata ?? undefined;
  if (timeout !== undefined && typeof timeout !== 'number') throw new HttpError(400, 'timeout must be a number');
  if (userMetadata !== undefined && !isObject(userMetadata)) throw new HttpError(400, 'userMetadata must be an object');
  if (running().length >= MAX_SESSIONS) throw new HttpError(429, `Limit of ${MAX_SESSIONS} running sessions reached`);
  const s = newSession({ timeout, userMetadata });
  try {
    Object.assign(s, await runner.start(s.id));
  } catch (err) {
    console.error(`session ${s.id} failed to start: ${err.message}`);
    await end(s.id, 'ERROR');
    throw new HttpError(500, 'Browser failed to start');
  }
  if (s.status !== 'RUNNING') { // ended while the container was still starting
    await runner.stop(s.id);
    throw new HttpError(500, 'Session ended before the browser was ready');
  }
  s.startedAt = s.updatedAt = now();
  const connectUrl = `${PUBLIC_WS}/v1/sessions/${s.id}/cdp?signingKey=${s.signingKey}`;
  return { ...pub(s), connectUrl, signingKey: s.signingKey };
}

async function route(req, res) {
  if (!trustedHost(req)) throw new HttpError(403, 'Host not allowed');
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { throw new HttpError(400, 'Bad URL'); }
  const { pathname } = url;
  if (req.method === 'GET' && pathname === '/healthz') return send(res, 200, { ok: true });
  if (!authed(req)) throw new HttpError(401, 'Missing or invalid API key');

  if (pathname === '/v1/sessions') {
    if (req.method === 'POST') return send(res, 201, await createSession(await readBody(req)));
    if (req.method === 'GET') {
      const status = url.searchParams.get('status');
      const list = [...sessions.values()].reverse().filter((s) => !status || s.status === status);
      return send(res, 200, list.map(pub));
    }
  }

  const id = pathname.match(/^\/v1\/sessions\/([^/]+)$/)?.[1];
  if (id) {
    const s = sessions.get(id);
    if (!s) throw new HttpError(404, 'Session not found');
    if (req.method === 'GET') return send(res, 200, pub(s));
    if (req.method === 'DELETE') return send(res, 200, pub(await end(id, 'COMPLETED')));
    if (req.method === 'POST') {
      const body = await readBody(req);
      if (body.status !== 'REQUEST_RELEASE') throw new HttpError(400, 'status must be REQUEST_RELEASE');
      return send(res, 200, pub((await end(id, 'COMPLETED')) ?? s));
    }
  }
  throw new HttpError(404, 'Route not found');
}

const server = http.createServer((req, res) => {
  route(req, res).catch((err) => {
    const code = err.statusCode || 500;
    if (!err.statusCode) console.error(err);
    if (res.headersSent) return res.destroy();
    if (code === 413) res.setHeader('connection', 'close');
    send(res, code, {
      statusCode: code,
      error: http.STATUS_CODES[code],
      message: err.statusCode ? err.message : 'Internal error',
    });
  });
});

// ---- 4. CDP WebSocket pipe -------------------------------------------------

server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { /* rejected below */ }
  const s = sessions.get(url?.pathname.match(/^\/v1\/sessions\/([^/]+)\/cdp$/)?.[1]);
  const allowed = trustedHost(req) && s && s.status === 'RUNNING' && s.port &&
    (same(url.searchParams.get('signingKey'), s.signingKey) || authed(req));
  if (!allowed) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  const up = net.connect(s.port, '127.0.0.1', () => {
    const h = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const k = req.rawHeaders[i].toLowerCase();
      if (k === 'host' || k === 'origin') continue;
      h.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    }
    up.write(`GET ${s.wsPath} HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\n${h.join('\r\n')}\r\n\r\n`);
    if (head?.length) up.write(head);
    socket.pipe(up); up.pipe(socket);
  });
  const kill = () => { socket.destroy(); up.destroy(); s.sockets.delete(socket); };
  for (const x of [socket, up]) { x.on('error', kill); x.on('close', kill); }
  s.sockets.add(socket);
});

// ---- 5. Boot ---------------------------------------------------------------

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  await runner.cleanup().catch((err) => console.error(err.message));
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await runner.cleanup();
server.listen(PORT, HOST, () => console.log(`self-hosted-headless-browser-api listening on http://${HOST}:${PORT}`));
