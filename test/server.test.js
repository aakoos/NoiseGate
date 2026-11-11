import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, test } from 'node:test';
import { NoiseGateError } from '../src/errors.js';
import { createOsvClient } from '../src/osv.js';
import { createAuth, parseCookies } from '../src/server/auth.js';
import { parseEnv } from '../src/server/env.js';
import { createApp, createRateLimiter } from '../src/server/index.js';
import { fakeOsvFetch, fakeRegistry, jsonResponse, project } from './helpers.js';

const servers = [];
after(() => Promise.all(servers.map((s) => new Promise((done) => s.close(done)))));

/** Start the app on a free port with every outside dependency faked. */
async function start({ env = {}, loadRepo, fetchImpl } = {}) {
  const loads = [];
  const logs = [];
  const handler = createApp({
    env,
    version: '9.9.9',
    publicUrl: 'http://localhost:8787',
    fetchImpl: fetchImpl ?? (async () => jsonResponse({}, 500)),
    osv: createOsvClient({ fetchImpl: fakeOsvFetch().fetchImpl }),
    registry: fakeRegistry({}),
    loadRepo:
      loadRepo ??
      (async (url, options) => {
        loads.push({ url, token: options.token });
        return project({ source: { type: 'github', label: 'owner/repo' } });
      }),
    log: (line) => logs.push(line),
  });
  const server = createServer(handler);
  servers.push(server);
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${server.address().port}`;
  const analyze = (url, headers = {}) =>
    fetch(`${base}/api/analyze`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ url }) });
  return { base, loads, logs, analyze };
}

const ndjson = async (res) => (await res.text()).trim().split('\n').map((line) => JSON.parse(line));

test('serves the frontend with a strict content security policy', async () => {
  const { base } = await start();
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(await page.text(), /<title>NoiseGate<\/title>/);
  const csp = page.headers.get('content-security-policy');
  assert.match(csp, /default-src 'self'/);
  assert.ok(!csp.includes('unsafe-inline'));
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');

  const script = await fetch(`${base}/app.js`);
  assert.match(script.headers.get('content-type'), /text\/javascript/);
});

test('static files cannot escape the web folder', async () => {
  const { base } = await start();
  for (const path of ['/../package.json', '/..%2fpackage.json', '/%2e%2e/%2e%2e/package.json', '/..%5csrc%5ccli.js', '/nope.html', '/sample.json.bak']) {
    const res = await fetch(`${base}${path}`);
    assert.equal(res.status, 404, path);
  }
  assert.equal((await fetch(`${base}/`, { method: 'DELETE' })).status, 405);
  assert.equal((await fetch(`${base}/api/unknown`)).status, 404);
});

test('GET /api/config describes the instance', async () => {
  const { base } = await start();
  const res = await fetch(`${base}/api/config`);
  assert.deepEqual(await res.json(), { version: '9.9.9', auth: { enabled: false, installUrl: null }, user: null });
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('POST /api/analyze streams progress, then the result', async () => {
  const { analyze, loads, logs } = await start();
  const res = await analyze('https://github.com/owner/repo');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/x-ndjson/);
  const messages = await ndjson(res);
  assert.deepEqual(messages.slice(0, 2).map((m) => m.stage), ['download', 'downloaded']);
  assert.ok(messages.slice(0, -1).every((m) => m.type === 'progress'));
  const last = messages.at(-1);
  assert.equal(last.type, 'result');
  assert.equal(last.result.stats.alerts, 6);
  assert.deepEqual(loads, [{ url: 'https://github.com/owner/repo', token: null }]);
  assert.equal(logs.length, 1);
  // 3 rather than the 2 of analyze.test.js: the server uses the shipped function data,
  // which knows nothing about the fixture advisories, so both lodash alerts stay real.
  assert.equal(last.result.stats.real, 3);
  assert.match(logs[0], /owner\/repo 6 alerts, 3 real/);
});

test('results of public repositories are cached briefly', async () => {
  const { analyze, loads } = await start();
  await (await analyze('https://github.com/owner/repo')).text();
  const again = await ndjson(await analyze('github.com/Owner/Repo'));
  assert.equal(loads.length, 1, 'the second request did not download anything');
  assert.deepEqual(again.map((m) => m.stage ?? m.type), ['cached', 'result']);
  await (await analyze('https://github.com/owner/repo/tree/dev')).text();
  assert.equal(loads.length, 2, 'another branch is another analysis');
});

test('bad input is refused before any work starts', async () => {
  const { base, analyze, loads } = await start();
  const invalid = await analyze('https://gitlab.com/a/b');
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error.code, 'URL_INVALID');

  const form = await fetch(`${base}/api/analyze`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'url=owner/repo' });
  assert.equal(form.status, 400, 'only JSON bodies: a cross-site form cannot trigger an analysis');

  const crossOrigin = await analyze('owner/repo', { origin: 'https://evil.example' });
  assert.equal(crossOrigin.status, 400);

  const huge = await fetch(`${base}/api/analyze`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'x'.repeat(10000) }) });
  assert.equal(huge.status, 400);
  const broken = await fetch(`${base}/api/analyze`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' });
  assert.equal(broken.status, 400);
  assert.equal(loads.length, 0);
});

test('analysis errors reach the client as a coded message, internals stay private', async () => {
  const known = await start({ loadRepo: async () => { throw new NoiseGateError('LOCK_NOT_FOUND', 'No package-lock.json', { owner: 'a' }); } });
  const messages = await ndjson(await known.analyze('owner/repo'));
  assert.deepEqual(messages.at(-1), {
    type: 'error',
    error: { code: 'LOCK_NOT_FOUND', message: 'No package-lock.json', details: { owner: 'a', signedIn: false, authEnabled: false } },
  });

  const crash = await start({ loadRepo: async () => { throw new Error('secret stack detail at /srv/app'); } });
  const text = await (await crash.analyze('owner/repo')).text();
  assert.match(text, /"code":"INTERNAL"/);
  assert.ok(!text.includes('secret stack detail'));
  assert.equal(crash.logs.length, 1, 'the server log keeps the details');
});

test('rate limit: a fixed number of analyses per client per window', async () => {
  const { analyze } = await start({ env: { RATE_LIMIT_PER_10MIN: '2' } });
  assert.equal((await analyze('owner/one')).status, 200);
  assert.equal((await analyze('owner/two')).status, 200);
  const limited = await analyze('owner/three');
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal((await limited.json()).error.code, 'RATE_LIMITED');
});

test('createRateLimiter slides its window', () => {
  let now = 0;
  const limiter = createRateLimiter({ limit: 2, windowMs: 1000, now: () => now });
  assert.equal(limiter.take('a').ok, true);
  assert.equal(limiter.take('a').ok, true);
  assert.deepEqual(limiter.take('a'), { ok: false, retryAfterMs: 1000 });
  assert.equal(limiter.take('b').ok, true, 'clients are counted separately');
  now = 1001;
  assert.equal(limiter.take('a').ok, true);
});

test('the server refuses new work when it is at capacity', async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const { analyze } = await start({
    env: { MAX_CONCURRENT: '1' },
    loadRepo: async () => {
      await gate;
      return project();
    },
  });
  const first = analyze('owner/slow');
  await new Promise((resolve) => setTimeout(resolve, 50));
  const second = await analyze('owner/other');
  assert.equal(second.status, 429);
  assert.equal((await second.json()).error.code, 'BUSY');
  release();
  assert.equal((await ndjson(await first)).at(-1).type, 'result');
});

// --- GitHub App sign-in -----------------------------------------------------------

const AUTH_ENV = { GITHUB_APP_CLIENT_ID: 'Iv1.client', GITHUB_APP_CLIENT_SECRET: 'shhh', GITHUB_APP_SLUG: 'noisegate-test' };

/** Stand-in for github.com's token endpoint and api.github.com/user. */
function fakeGitHubAuth({ tokenResponse = { access_token: 'ghu_usertoken', expires_in: 28800 } } = {}) {
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url: String(url), headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : null });
    if (String(url) === 'https://github.com/login/oauth/access_token') return jsonResponse(tokenResponse);
    if (String(url) === 'https://api.github.com/user') {
      return init.headers.authorization === 'Bearer ghu_usertoken'
        ? jsonResponse({ login: 'octocat', avatar_url: 'https://avatars.githubusercontent.com/u/1' })
        : jsonResponse({}, 401);
    }
    return jsonResponse({}, 404);
  };
  return { fetchImpl, requests };
}

const cookiesOf = (res) => res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

async function signIn(base) {
  const login = await fetch(`${base}/auth/login`, { redirect: 'manual' });
  const state = new URL(login.headers.get('location')).searchParams.get('state');
  const callback = await fetch(`${base}/auth/callback?code=one-time-code&state=${state}`, { redirect: 'manual', headers: { cookie: cookiesOf(login) } });
  return { login, callback, state, session: cookiesOf(callback) };
}

test('sign-in is off unless the GitHub App is configured', async () => {
  const { base } = await start();
  assert.equal((await fetch(`${base}/auth/login`, { redirect: 'manual' })).status, 404);
});

test('sign-in: redirect to GitHub, code exchange, session cookie', async () => {
  const github = fakeGitHubAuth();
  const { base } = await start({ env: AUTH_ENV, fetchImpl: github.fetchImpl });
  const { login, callback, state, session } = await signIn(base);

  assert.equal(login.status, 302);
  const target = new URL(login.headers.get('location'));
  assert.equal(`${target.origin}${target.pathname}`, 'https://github.com/login/oauth/authorize');
  assert.equal(target.searchParams.get('client_id'), 'Iv1.client');
  assert.equal(target.searchParams.get('redirect_uri'), 'http://localhost:8787/auth/callback');
  assert.match(state, /^[0-9a-f]{48}$/);
  assert.ok(!login.headers.get('location').includes('shhh'), 'the client secret never goes to the browser');

  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get('location'), '/');
  const sessionCookie = callback.headers.getSetCookie().find((c) => c.startsWith('ng_sid='));
  assert.match(sessionCookie, /HttpOnly/);
  assert.match(sessionCookie, /SameSite=Lax/);
  assert.ok(!sessionCookie.includes('ghu_usertoken'), 'the cookie holds a session id, not the token');
  assert.deepEqual(github.requests[0].body, {
    client_id: 'Iv1.client', client_secret: 'shhh', code: 'one-time-code', redirect_uri: 'http://localhost:8787/auth/callback',
  });

  const config = await (await fetch(`${base}/api/config`, { headers: { cookie: session } })).json();
  assert.deepEqual(config.user, { login: 'octocat', avatar: 'https://avatars.githubusercontent.com/u/1' });
  assert.equal(config.auth.installUrl, 'https://github.com/apps/noisegate-test/installations/new');
  assert.ok(!JSON.stringify(config).includes('ghu_'), 'the token is never sent to the browser');
});

test('a signed-in analysis uses the user’s token and bypasses the shared cache', async () => {
  const github = fakeGitHubAuth();
  const { base, analyze, loads, logs } = await start({ env: AUTH_ENV, fetchImpl: github.fetchImpl });
  const { session } = await signIn(base);
  await (await analyze('owner/private', { cookie: session })).text();
  await (await analyze('owner/private', { cookie: session })).text();
  assert.deepEqual(loads.map((l) => l.token), ['ghu_usertoken', 'ghu_usertoken'], 'never served from the cache');
  const anonymous = await ndjson(await analyze('owner/private'));
  assert.equal(loads.length, 3, 'and never stored in it for others');
  assert.equal(loads[2].token, null);
  assert.equal(anonymous.at(-1).type, 'result');
  assert.ok(logs.slice(0, 2).every((line) => !line.includes('owner/private')), 'private repository names stay out of the log');
});

test('sign-out ends the session', async () => {
  const { base } = await start({ env: AUTH_ENV, fetchImpl: fakeGitHubAuth().fetchImpl });
  const { session } = await signIn(base);
  const out = await fetch(`${base}/auth/logout`, { method: 'POST', headers: { cookie: session } });
  assert.equal(out.status, 200);
  assert.match(out.headers.getSetCookie()[0], /ng_sid=; .*Max-Age=0/);
  const config = await (await fetch(`${base}/api/config`, { headers: { cookie: session } })).json();
  assert.equal(config.user, null);
  assert.equal((await fetch(`${base}/auth/logout`, { redirect: 'manual' })).status, 404, 'signing out needs a POST');
});

test('the callback rejects a forged, replayed or mismatched state', async () => {
  const github = fakeGitHubAuth();
  const { base } = await start({ env: AUTH_ENV, fetchImpl: github.fetchImpl });
  const failed = (res) => res.status === 302 && res.headers.get('location') === '/?signin=failed';

  const login = await fetch(`${base}/auth/login`, { redirect: 'manual' });
  const state = new URL(login.headers.get('location')).searchParams.get('state');
  const cookie = cookiesOf(login);

  const forged = await fetch(`${base}/auth/callback?code=x&state=${'0'.repeat(48)}`, { redirect: 'manual', headers: { cookie: `ng_state=${'0'.repeat(48)}` } });
  assert.ok(failed(forged), 'a state the server never issued');
  const noCookie = await fetch(`${base}/auth/callback?code=x&state=${state}`, { redirect: 'manual' });
  assert.ok(failed(noCookie), 'a state issued to another browser');
  const replay = await fetch(`${base}/auth/callback?code=x&state=${state}`, { redirect: 'manual', headers: { cookie } });
  assert.ok(failed(replay), 'a state is single-use, and the failed attempt above consumed it');
  assert.equal(github.requests.length, 0, 'GitHub was never contacted');
});

test('the callback fails cleanly when GitHub refuses the code', async () => {
  const github = fakeGitHubAuth({ tokenResponse: { error: 'bad_verification_code' } });
  const { base } = await start({ env: AUTH_ENV, fetchImpl: github.fetchImpl });
  const { callback } = await signIn(base);
  assert.equal(callback.headers.get('location'), '/?signin=failed');
  assert.ok(!callback.headers.getSetCookie().some((c) => c.startsWith('ng_sid=')));
});

test('sessions expire, and cookies are marked Secure behind https', async () => {
  let now = 1_000_000;
  const auth = createAuth({ clientId: 'id', clientSecret: 'secret', publicUrl: 'https://noisegate.example', fetchImpl: fakeGitHubAuth().fetchImpl, now: () => now });
  const { cookies } = auth.beginLogin();
  assert.match(cookies[0], /; Secure$/);
  const state = parseCookies(cookies[0].split(';')[0]).ng_state;
  const outcome = await auth.finishLogin({ headers: { cookie: `ng_state=${state}` } }, new URLSearchParams({ code: 'c', state }));
  assert.equal(outcome.ok, true);
  const request = { headers: { cookie: outcome.cookies[0].split(';')[0] } };
  assert.equal(auth.sessionOf(request).login, 'octocat');
  now += 8 * 60 * 60 * 1000 + 1;
  assert.equal(auth.sessionOf(request), null);
});

// --- .env ---------------------------------------------------------------------------

test('parseEnv reads KEY=value lines', () => {
  const env = parseEnv(['# comment', 'PORT=8787', 'export HOST = 0.0.0.0', 'QUOTED="a b # not a comment"', "SINGLE='x=y'", 'TRAILING=value # comment', 'EMPTY=', 'not a line', '9BAD=x', ''].join('\r\n'));
  assert.deepEqual(env, { PORT: '8787', HOST: '0.0.0.0', QUOTED: 'a b # not a comment', SINGLE: 'x=y', TRAILING: 'value', EMPTY: '' });
});
