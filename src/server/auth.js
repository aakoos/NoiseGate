/**
 * Optional GitHub sign-in through a GitHub App (user-to-server tokens).
 *
 * Why a GitHub App rather than a classic OAuth app: the user chooses which
 * repositories the app may read, and the app asks for read-only "Contents" access.
 * Requests made with the user's token count against that user's own rate limit.
 *
 * Enabled only when GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET are set.
 * Tokens are kept in memory, tied to an HttpOnly session cookie, and are never
 * sent to the browser or written to logs.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';

const SESSION_COOKIE = 'ng_sid';
const STATE_COOKIE = 'ng_state';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_SESSIONS = 5000;

export function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

export function createAuth({
  clientId,
  clientSecret,
  appSlug = null,
  publicUrl,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
} = {}) {
  const enabled = Boolean(clientId && clientSecret);
  const secure = String(publicUrl ?? '').startsWith('https://');
  const sessions = new Map();
  const states = new Map();

  const cookie = (name, value, maxAgeSeconds) =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;

  function prune() {
    const t = now();
    for (const [id, session] of sessions) if (session.expires < t) sessions.delete(id);
    for (const [state, expires] of states) if (expires < t) states.delete(state);
    while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
  }

  /** The signed-in session for a request, or null. */
  function sessionOf(req) {
    if (!enabled) return null;
    const id = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    const session = id ? sessions.get(id) : null;
    if (!session || session.expires < now()) return null;
    return session;
  }

  /** Step 1: send the browser to GitHub. Returns { location, cookies }. */
  function beginLogin() {
    prune();
    const state = randomBytes(24).toString('hex');
    states.set(state, now() + STATE_TTL_MS);
    const url = new URL('https://github.com/login/oauth/authorize');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', `${publicUrl}/auth/callback`);
    url.searchParams.set('state', state);
    return { location: url.toString(), cookies: [cookie(STATE_COOKIE, state, STATE_TTL_MS / 1000)] };
  }

  /** Step 2: GitHub sent the browser back with a one-time code. */
  async function finishLogin(req, query) {
    const state = query.get('state') ?? '';
    const code = query.get('code') ?? '';
    const expected = parseCookies(req.headers.cookie)[STATE_COOKIE] ?? '';
    const known = states.get(state);
    states.delete(state);
    if (!code || !state || !known || known < now() || !safeEqual(state, expected)) {
      return { ok: false, cookies: [cookie(STATE_COOKIE, '', 0)] };
    }

    const tokenRes = await fetchImpl('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'noisegate' },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: `${publicUrl}/auth/callback`,
      }),
      signal: AbortSignal.timeout(15000),
    });
    const tokenJson = tokenRes.ok ? await tokenRes.json() : {};
    const token = tokenJson.access_token;
    if (!token) return { ok: false, cookies: [cookie(STATE_COOKIE, '', 0)] };

    const userRes = await fetchImpl('https://api.github.com/user', {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'noisegate' },
      signal: AbortSignal.timeout(15000),
    });
    const user = userRes.ok ? await userRes.json() : {};
    if (!user.login) return { ok: false, cookies: [cookie(STATE_COOKIE, '', 0)] };

    prune();
    const id = randomBytes(32).toString('hex');
    const lifetime = Math.min(SESSION_TTL_MS, (Number(tokenJson.expires_in) || Infinity) * 1000);
    sessions.set(id, { token, login: user.login, avatar: user.avatar_url ?? null, expires: now() + lifetime });
    return {
      ok: true,
      cookies: [cookie(SESSION_COOKIE, id, Math.floor(lifetime / 1000)), cookie(STATE_COOKIE, '', 0)],
    };
  }

  function logout(req) {
    const id = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (id) sessions.delete(id);
    return { cookies: [cookie(SESSION_COOKIE, '', 0)] };
  }

  return {
    enabled,
    installUrl: enabled && appSlug ? `https://github.com/apps/${encodeURIComponent(appSlug)}/installations/new` : null,
    sessionOf,
    beginLogin,
    finishLogin,
    logout,
  };
}
