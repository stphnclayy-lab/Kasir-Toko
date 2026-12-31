'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { createAppServer } = require('./server');

const tempDirPromise = fs.mkdtemp(path.join(os.tmpdir(), 'kasir-toko-test-'));
let server;
let baseUrl;
let cookie;

before(async () => {
  const tempDir = await tempDirPromise;
  server = createAppServer({
    adminPassword: 'contoh-kata-sandi-yang-panjang',
    sessionSecret: 'test-session-secret-12345678901234567890',
    dataDir: tempDir,
    staticDir: __dirname,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await fs.rm(await tempDirPromise, { recursive: true, force: true });
});

test('health check is public and cloud state requires login', async () => {
  const health = await fetch(`${baseUrl}/api/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const state = await fetch(`${baseUrl}/api/state`);
  assert.equal(state.status, 401);
});

test('login authenticates and state updates use revision checks', async () => {
  const denied = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'wrong-password' }),
  });
  assert.equal(denied.status, 401);

  const login = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'contoh-kata-sandi-yang-panjang' }),
  });
  assert.equal(login.status, 200);
  cookie = login.headers.get('set-cookie').split(';')[0];

  const initial = await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie } });
  assert.deepEqual(await initial.json(), { revision: 0, state: null });

  const state = {
    v: 2,
    set: { shop: 'Toko Uji' },
    groups: [],
    sales: [],
    stock: [],
    daily: { d: {}, m: {} },
    seq: { date: '', n: 0 },
    qris: null,
  };
  const saved = await fetch(`${baseUrl}/api/state`, {
    method: 'PUT',
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: 0, state }),
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { revision: 1 });

  const concurrent = await Promise.all(['Perangkat A', 'Perangkat B'].map(shop => fetch(`${baseUrl}/api/state`, {
    method: 'PUT',
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: 1, state: { ...state, set: { shop } } }),
  })));
  assert.deepEqual(concurrent.map(response => response.status).sort(), [200, 409]);

  const conflict = await fetch(`${baseUrl}/api/state`, {
    method: 'PUT',
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: 0, state }),
  });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).revision, 2);

  const loaded = await fetch(`${baseUrl}/api/state`, { headers: { Cookie: cookie } });
  const result = await loaded.json();
  assert.equal(result.revision, 2);
  assert.ok(['Perangkat A', 'Perangkat B'].includes(result.state.set.shop));
});

test('static server serves the app but does not expose data files', async () => {
  const page = await fetch(baseUrl);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);

  const hidden = await fetch(`${baseUrl}/.gitignore`);
  assert.equal(hidden.status, 404);
  assert.equal((await fetch(`${baseUrl}/package.json`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/README.md`)).status, 404);
});
