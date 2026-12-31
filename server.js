'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');

const MAX_BODY = 6 * 1024 * 1024;
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const COOKIE_NAME = 'kasir_session';
const STATIC_FILES = new Set(['index.html', 'cloud-sync.js', 'sw.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png']);
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
};

function json(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sign(value, secret) {
  return crypto.createHmac('sha256', secret).update(value).digest('base64url');
}

function makeSession(secret) {
  const payload = Buffer.from(JSON.stringify({
    exp: Date.now() + SESSION_MS,
    nonce: crypto.randomBytes(16).toString('hex'),
  })).toString('base64url');
  return payload + '.' + sign(payload, secret);
}

function validSession(token, secret) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const expected = Buffer.from(sign(parts[0], secret));
  const actual = Buffer.from(parts[1]);
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    return Number.isSafeInteger(payload.exp) && payload.exp > Date.now();
  } catch {
    return false;
  }
}

function cookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').map(part => {
    const i = part.indexOf('=');
    return i < 0 ? ['', ''] : [part.slice(0, i).trim(), part.slice(i + 1).trim()];
  }).filter(([key]) => key));
}

function validateState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return false;
  return state.set && typeof state.set === 'object' && !Array.isArray(state.set)
    && Array.isArray(state.groups)
    && Array.isArray(state.sales)
    && Array.isArray(state.stock)
    && state.daily && typeof state.daily === 'object' && !Array.isArray(state.daily)
    && state.seq && typeof state.seq === 'object' && !Array.isArray(state.seq)
    && (state.qris === null || typeof state.qris === 'string');
}

function createAppServer({
  adminPassword,
  sessionSecret,
  dataDir = path.join(__dirname, 'data'),
  staticDir = __dirname,
} = {}) {
  if (typeof adminPassword !== 'string' || adminPassword.length < 12) {
    throw new Error('ADMIN_PASSWORD must be at least 12 characters.');
  }
  if (typeof sessionSecret !== 'string' || Buffer.byteLength(sessionSecret) < 32) {
    throw new Error('SESSION_SECRET must contain at least 32 bytes.');
  }

  const stateFile = path.join(dataDir, 'state.json');
  let writeQueue = Promise.resolve();
  const loginAttempts = new Map();

  async function readState() {
    try {
      const contents = await fs.readFile(stateFile, 'utf8');
      const current = JSON.parse(contents);
      if (!Number.isSafeInteger(current.revision) || current.revision < 1 || !validateState(current.state)) {
        throw new Error('Stored cloud state is invalid.');
      }
      return current;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async function writeState(revision, state) {
    await fs.mkdir(dataDir, { recursive: true });
    const tempFile = path.join(dataDir, `state.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    const contents = JSON.stringify({ revision, updatedAt: new Date().toISOString(), state });
    try {
      await fs.writeFile(tempFile, contents, { mode: 0o600, flag: 'wx' });
      await fs.rename(tempFile, stateFile);
    } finally {
      await fs.rm(tempFile, { force: true });
    }
  }

  async function updateState(expectedRevision, state) {
    const operation = writeQueue.then(async () => {
      const current = await readState();
      const revision = current ? current.revision : 0;
      if (revision !== expectedRevision) return { conflict: true, current };
      const next = { revision: revision + 1, updatedAt: new Date().toISOString(), state };
      await writeState(next.revision, state);
      return { conflict: false, current: next };
    });
    writeQueue = operation.catch(() => {});
    return operation;
  }

  function originIsSame(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      const forwardedHost = req.headers['x-forwarded-host'];
      const forwardedProto = req.headers['x-forwarded-proto'];
      const host = String(forwardedHost || req.headers.host || '').split(',')[0].trim();
      const proto = String(forwardedProto || 'http').split(',')[0].trim();
      return new URL(origin).origin === `${proto}://${host}`;
    } catch {
      return false;
    }
  }

  function rateLimitKey(req) {
    return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
  }

  function rateLimited(req) {
    const key = rateLimitKey(req);
    const now = Date.now();
    const entry = loginAttempts.get(key);
    for (const [address, value] of loginAttempts) {
      if (value.until <= now) loginAttempts.delete(address);
    }
    return !!entry && entry.until > now && entry.count >= 10;
  }

  function recordLoginFailure(req) {
    const key = rateLimitKey(req);
    const now = Date.now();
    let entry = loginAttempts.get(key);
    if (!entry || entry.until <= now) entry = { count: 0, until: now + 15 * 60 * 1000 };
    entry.count++;
    loginAttempts.set(key, entry);
  }

  function clearLoginFailures(req) {
    loginAttempts.delete(rateLimitKey(req));
  }

  function secureRequest(req) {
    return process.env.NODE_ENV === 'production' || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  }

  function isAuthenticated(req) {
    return validSession(cookies(req)[COOKIE_NAME], sessionSecret);
  }

  function serveStatic(req, res, pathname) {
    let relative;
    try {
      relative = decodeURIComponent(pathname === '/' ? '/index.html' : pathname).replace(/^\/+/, '');
    } catch {
      json(res, 400, { error: 'Invalid path' });
      return;
    }
    if (!STATIC_FILES.has(relative) || relative.includes('\\') || relative.split('/').some(part => part.startsWith('.'))) {
      json(res, 404, { error: 'Not found' });
      return;
    }
    const file = path.resolve(staticDir, relative);
    if (!file.startsWith(path.resolve(staticDir) + path.sep)) {
      json(res, 404, { error: 'Not found' });
      return;
    }
    const type = CONTENT_TYPES[path.extname(file)];
    if (!type) {
      json(res, 404, { error: 'Not found' });
      return;
    }
    fs.readFile(file).then(contents => {
      res.writeHead(200, {
        'Content-Type': type,
        'Cache-Control': path.basename(file) === 'index.html' || path.basename(file) === 'sw.js'
          ? 'no-cache'
          : 'public, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'same-origin',
        'X-Frame-Options': 'DENY',
      });
      res.end(contents);
    }).catch(error => {
      if (error.code === 'ENOENT') json(res, 404, { error: 'Not found' });
      else json(res, 500, { error: 'Unable to read application file' });
    });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      if (url.pathname === '/api/health' && req.method === 'GET') {
        json(res, 200, { ok: true });
        return;
      }
      if (url.pathname === '/api/login' && req.method === 'POST') {
        if (!originIsSame(req)) {
          json(res, 403, { error: 'Origin not allowed' });
          return;
        }
        if (rateLimited(req)) {
          json(res, 429, { error: 'Too many login attempts. Try again in 15 minutes.' });
          return;
        }
        let body;
        try {
          body = await readBody(req);
        } catch (error) {
          json(res, error.status || 400, { error: error.message });
          return;
        }
        const supplied = crypto.createHash('sha256').update(String(body && body.password || '')).digest();
        const expected = crypto.createHash('sha256').update(adminPassword).digest();
        if (!crypto.timingSafeEqual(supplied, expected)) {
          recordLoginFailure(req);
          json(res, 401, { error: 'Kata sandi salah.' });
          return;
        }
        clearLoginFailures(req);
        const secure = secureRequest(req);
        const cookie = `${COOKIE_NAME}=${makeSession(sessionSecret)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${secure ? '; Secure' : ''}`;
        json(res, 200, { ok: true }, { 'Set-Cookie': cookie });
        return;
      }
      if (url.pathname === '/api/logout' && req.method === 'POST') {
        if (!originIsSame(req)) {
          json(res, 403, { error: 'Origin not allowed' });
          return;
        }
        json(res, 200, { ok: true }, {
          'Set-Cookie': `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureRequest(req) ? '; Secure' : ''}`,
        });
        return;
      }
      if (url.pathname === '/api/state' && (req.method === 'GET' || req.method === 'PUT')) {
        if (!isAuthenticated(req)) {
          json(res, 401, { error: 'Login required' });
          return;
        }
        if (req.method === 'GET') {
          try {
            const current = await readState();
            json(res, 200, current
              ? { revision: current.revision, state: current.state }
              : { revision: 0, state: null });
          } catch {
            json(res, 500, { error: 'Unable to read cloud data' });
          }
          return;
        }
        if (!originIsSame(req)) {
          json(res, 403, { error: 'Origin not allowed' });
          return;
        }
        let body;
        try {
          body = await readBody(req);
        } catch (error) {
          json(res, error.status || 400, { error: error.message });
          return;
        }
        if (!body || !Number.isSafeInteger(body.revision) || body.revision < 0 || !validateState(body.state)) {
          json(res, 400, { error: 'Invalid state or revision' });
          return;
        }
        if (Buffer.byteLength(JSON.stringify(body.state)) > MAX_BODY) {
          json(res, 413, { error: 'Cloud data is too large' });
          return;
        }
        try {
          const result = await updateState(body.revision, body.state);
          if (result.conflict) {
            json(res, 409, {
              error: 'revision_conflict',
              revision: result.current ? result.current.revision : 0,
              state: result.current ? result.current.state : null,
            });
          } else {
            json(res, 200, { revision: result.current.revision });
          }
        } catch {
          json(res, 500, { error: 'Unable to save cloud data' });
        }
        return;
      }
      json(res, 404, { error: 'Not found' });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      json(res, 405, { error: 'Method not allowed' });
      return;
    }
    serveStatic(req, res, url.pathname);
  });

  return server;
}

if (require.main === module) {
  const server = createAppServer({
    adminPassword: process.env.ADMIN_PASSWORD,
    sessionSecret: process.env.SESSION_SECRET,
    dataDir: process.env.DATA_DIR || path.join(__dirname, 'data'),
  });
  const port = Number(process.env.PORT || 3000);
  server.listen(port, '0.0.0.0', () => {
    console.log(`Kasir-Toko listening on port ${port}`);
  });
}

module.exports = { createAppServer };
