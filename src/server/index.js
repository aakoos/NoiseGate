/**
 * Web backend: a thin layer over the shared engine.
 *
 *   GET  /                 the frontend (static files from web/)
 *   GET  /api/config       version, whether sign-in is enabled, who is signed in
 *   POST /api/analyze      { url } -> newline-delimited JSON: progress events, then the result
 *   GET  /auth/login       GitHub App sign-in (only when configured)
 *   GET  /auth/callback
 *   POST /auth/logout
 *
 * The analysed code lives in memory for the duration of a request. Results of
 * public repositories are cached briefly; results of private ones never are.
 */

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyze, toolVersion } from '../analyze.js';
import { NoiseGateError, httpStatusFor } from '../errors.js';
import { createOsvClient } from '../osv.js';
import { createRegistryClient } from '../registry.js';
import { loadGitHubRepo, parseGitHubUrl } from '../sources/github.js';
import { createAuth } from './auth.js';
import { loadEnvFile } from './env.js';

const WEB_ROOT = resolve(fileURLToPath(new URL('../../web/', import.meta.url)));
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};
const SECURITY_HEADERS = {
  'content-security-policy': [
    "default-src 'self'",
    "style-src 'self' https://fonts.googleapis.com",
    'font-src https://fonts.gstatic.com',
    "img-src 'self' data: https://avatars.githubusercontent.com",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; '),
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
};
const MAX_BODY_BYTES = 4096;

/** Sliding-window limiter: at most `limit` hits per `windowMs` for each key. */
export function createRateLimiter({ limit, windowMs, now = () => Date.now() }) {
  const hits = new Map();
  return {
    take(key) {
      const t = now();
      const recent = (hits.get(key) ?? []).filter((at) => at > t - windowMs);
      if (recent.length >= limit) {
        hits.set(key, recent);
        return { ok: false, retryAfterMs: recent[0] + windowMs - t };
      }
      recent.push(t);
      hits.set(key, recent);
      if (hits.size > 10000) {
        for (const [k, list] of hits) if (!list.some((at) => at > t - windowMs)) hits.delete(k);
      }
      return { ok: true, retryAfterMs: 0 };
    },
  };
}

function createTtlCache({ ttlMs, maxEntries }) {
  const map = new Map();
  return {
    get(key) {
      const hit = map.get(key);
      if (!hit) return undefined;
      if (hit.expires < Date.now()) {
        map.delete(key);
        return undefined;
      }
      return hit.value;
    },
    set(key, value) {
      if (map.size >= maxEntries) map.delete(map.keys().next().value);
      map.set(key, { value, expires: Date.now() + ttlMs });
    },
  };
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new NoiseGateError('URL_INVALID', 'Request body too large');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    return body && typeof body === 'object' ? body : {};
  } catch {
    throw new NoiseGateError('URL_INVALID', 'Request body is not valid JSON');
  }
}

/**
 * Build the request handler. Everything that touches the outside world can be
 * injected, which is how the tests run it without a network.
 */
export function createApp({
  env = process.env,
  version = '0.0.0',
  publicUrl,
  fetchImpl = globalThis.fetch,
  osv = createOsvClient({ fetchImpl, userAgent: `noisegate/${version}` }),
  registry = createRegistryClient({ fetchImpl, userAgent: `noisegate/${version}` }),
  loadRepo = loadGitHubRepo,
  log = console.log,
} = {}) {
  const auth = createAuth({
    clientId: env.GITHUB_APP_CLIENT_ID,
    clientSecret: env.GITHUB_APP_CLIENT_SECRET,
    appSlug: env.GITHUB_APP_SLUG,
    publicUrl,
    fetchImpl,
  });
  const limiter = createRateLimiter({
    limit: Number(env.RATE_LIMIT_PER_10MIN) || 10,
    windowMs: 10 * 60 * 1000,
  });
  const maxConcurrent = Number(env.MAX_CONCURRENT) || 4;
  const results = createTtlCache({ ttlMs: 10 * 60 * 1000, maxEntries: 100 });
  const trustProxy = env.TRUST_PROXY === '1';
  let active = 0;

  const clientIp = (req) =>
    (trustProxy && String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim()) || req.socket.remoteAddress || 'unknown';

  function send(res, status, body, headers = {}) {
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : MIME['.json'],
      'cache-control': 'no-store',
      ...headers,
    });
    res.end(payload);
  }

  const sendError = (res, err, headers) => {
    const code = err instanceof NoiseGateError ? err.code : 'INTERNAL';
    send(res, httpStatusFor(code), { error: { code, message: err.message, details: err.details ?? {} } }, headers);
  };

  async function serveStatic(req, res, pathname) {
    const relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
    const file = normalize(join(WEB_ROOT, relative));
    if (file !== WEB_ROOT && !file.startsWith(WEB_ROOT + sep)) return send(res, 404, 'Not found');
    const type = MIME[extname(file).toLowerCase()];
    let info;
    try {
      info = await stat(file);
    } catch {
      info = null;
    }
    if (!type || !info?.isFile()) return send(res, 404, 'Not found');
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': type,
      'content-length': info.size,
      'cache-control': 'no-cache',
    });
    if (req.method === 'HEAD') return res.end();
    createReadStream(file).pipe(res);
  }

  async function handleAnalyze(req, res) {
    // Browsers only send a JSON content type cross-site after a CORS preflight, which we never grant.
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
      return sendError(res, new NoiseGateError('URL_INVALID', 'Expected application/json'));
    }
    const origin = req.headers.origin;
    if (origin && publicUrl && origin !== new URL(publicUrl).origin && origin !== `http://${req.headers.host}`) {
      return sendError(res, new NoiseGateError('URL_INVALID', 'Cross-origin requests are not allowed'));
    }

    const body = await readJsonBody(req);
    const parsed = parseGitHubUrl(body.url); // throws URL_INVALID
    const session = auth.sessionOf(req);
    const cacheKey = JSON.stringify([parsed.owner.toLowerCase(), parsed.repo.toLowerCase(), parsed.candidates]);

    const quota = limiter.take(session ? `user:${session.login}` : `ip:${clientIp(req)}`);
    if (!quota.ok) {
      const retryAfter = Math.ceil(quota.retryAfterMs / 1000);
      return sendError(res, new NoiseGateError('RATE_LIMITED', 'Too many analyses', { retryAfter }), {
        'retry-after': String(retryAfter),
      });
    }
    if (active >= maxConcurrent) {
      return sendError(res, new NoiseGateError('BUSY', 'The server is busy, try again in a moment'), { 'retry-after': '10' });
    }

    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    });
    const write = (message) => res.writable && res.write(`${JSON.stringify(message)}\n`);

    // A signed-in user may be asking about a private repository: never serve or fill the shared cache.
    const cached = session ? undefined : results.get(cacheKey);
    if (cached) {
      write({ type: 'progress', stage: 'cached' });
      write({ type: 'result', result: cached });
      return res.end();
    }

    active++;
    const started = Date.now();
    try {
      write({ type: 'progress', stage: 'download' });
      const project = await loadRepo(body.url, { token: session?.token ?? null, fetchImpl });
      write({ type: 'progress', stage: 'downloaded', files: project.files.length });
      const result = await analyze(project, {
        osv,
        registry,
        onProgress: (event) => write({ type: 'progress', ...event }),
      });
      if (!session) results.set(cacheKey, result);
      write({ type: 'result', result });
      log(
        `[analyze] ${session ? '(signed-in user)' : project.source.label} ` +
          `${result.stats.alerts} alerts, ${result.stats.real} real, ${Date.now() - started} ms`,
      );
    } catch (err) {
      const known = err instanceof NoiseGateError;
      if (!known) log(`[analyze] unexpected error: ${err?.stack ?? err}`);
      const details = { ...(known ? err.details : {}), signedIn: Boolean(session), authEnabled: auth.enabled };
      write({
        type: 'error',
        error: { code: known ? err.code : 'INTERNAL', message: known ? err.message : 'Internal error', details },
      });
    } finally {
      active--;
      res.end();
    }
  }

  return async function handler(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;
    try {
      if (pathname === '/api/config' && req.method === 'GET') {
        const session = auth.sessionOf(req);
        return send(res, 200, {
          version,
          auth: { enabled: auth.enabled, installUrl: auth.installUrl },
          user: session ? { login: session.login, avatar: session.avatar } : null,
        });
      }
      if (pathname === '/api/analyze' && req.method === 'POST') return await handleAnalyze(req, res);

      if (pathname.startsWith('/auth/')) {
        if (!auth.enabled) return send(res, 404, 'Sign-in is not configured');
        if (pathname === '/auth/login' && req.method === 'GET') {
          const { location, cookies } = auth.beginLogin();
          res.writeHead(302, { ...SECURITY_HEADERS, location, 'set-cookie': cookies, 'cache-control': 'no-store' });
          return res.end();
        }
        if (pathname === '/auth/callback' && req.method === 'GET') {
          const outcome = await auth.finishLogin(req, url.searchParams);
          res.writeHead(302, {
            ...SECURITY_HEADERS,
            location: outcome.ok ? '/' : '/?signin=failed',
            'set-cookie': outcome.cookies,
            'cache-control': 'no-store',
          });
          return res.end();
        }
        if (pathname === '/auth/logout' && req.method === 'POST') {
          const { cookies } = auth.logout(req);
          return send(res, 200, { ok: true }, { 'set-cookie': cookies });
        }
        return send(res, 404, 'Not found');
      }

      if (pathname.startsWith('/api/')) return send(res, 404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
      return await serveStatic(req, res, pathname);
    } catch (err) {
      if (res.headersSent) return res.end();
      if (!(err instanceof NoiseGateError)) log(`[server] ${err?.stack ?? err}`);
      return sendError(res, err instanceof NoiseGateError ? err : new Error('Internal error'));
    }
  };
}

export async function startServer({ port, host, env = process.env } = {}) {
  loadEnvFile(undefined, env);
  const listenPort = port ?? (Number(env.PORT) || 8787);
  const listenHost = host ?? env.HOST ?? '127.0.0.1';
  const publicUrl = (env.PUBLIC_URL || `http://localhost:${listenPort}`).replace(/\/$/, '');
  const handler = createApp({ env, version: await toolVersion(), publicUrl });
  const server = createServer(handler);
  server.requestTimeout = 180000;
  await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(listenPort, listenHost, done);
  });
  return { server, url: publicUrl, close: () => new Promise((done) => server.close(done)) };
}
