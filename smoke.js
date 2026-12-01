import { execFileSync } from 'node:child_process';

const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const API_KEY = process.env.API_KEY || 'local';

const call = async (method, path, { body, auth = true } = {}) => {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(auth ? { 'x-bb-api-key': API_KEY } : {}) },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

const check = (ok, label, detail) => {
  if (!ok) throw new Error(`${label}: ${JSON.stringify(detail)}`);
  console.log(`ok - ${label}`);
};

// Opens a CDP socket and sends one command. Resolves { opened, reply }.
const cdp = (url, command) => new Promise((resolve) => {
  const ws = new WebSocket(url);
  let opened = false;
  const done = (reply) => { clearTimeout(timer); ws.close(); resolve({ opened, reply }); };
  const timer = setTimeout(() => done(null), 15_000);
  ws.onopen = () => { opened = true; ws.send(JSON.stringify(command)); };
  ws.onmessage = (e) => done(JSON.parse(e.data));
  ws.onerror = () => done(null);
  ws.onclose = () => done(null);
});

let id;
try {
  const health = await call('GET', '/healthz', { auth: false });
  check(health.status === 200, '1 healthz returns 200', health);

  const anon = await call('GET', '/v1/sessions', { auth: false });
  check(anon.status === 401, '2 sessions without a key returns 401', anon);

  const made = await call('POST', '/v1/sessions', { body: { timeout: 120 } });
  id = made.body.id;
  check(made.status === 201 && id && made.body.connectUrl, '3 create returns 201',
    { status: made.status, message: made.body.message });

  const good = await cdp(made.body.connectUrl, { id: 1, method: 'Browser.getVersion' });
  check(good.reply?.result?.product?.includes('Chrome'), '4 CDP answers Browser.getVersion', good);

  const wrong = new URL(made.body.connectUrl);
  wrong.searchParams.set('signingKey', 'x'.repeat(made.body.signingKey.length));
  const bad = await cdp(wrong.href, { id: 1, method: 'Browser.getVersion' });
  check(!bad.opened, '5 wrong signingKey fails to open', { opened: bad.opened });

  const released = await call('POST', `/v1/sessions/${id}`, { body: { status: 'REQUEST_RELEASE' } });
  check(released.body.status === 'COMPLETED', '6 release returns COMPLETED', released);

  const after = await call('GET', `/v1/sessions/${id}`);
  const left = execFileSync('docker', ['ps', '-q', '--filter', `label=bapi.session=${id}`], { encoding: 'utf8' }).trim();
  check(after.body.status === 'COMPLETED' && left === '', '7 session completed and container gone',
    { status: after.body.status, left });

  console.log('PASS');
} catch (err) {
  console.error(`FAIL - ${err.message}`);
  if (id) await call('DELETE', `/v1/sessions/${id}`).catch(() => {});
  process.exitCode = 1;
}
