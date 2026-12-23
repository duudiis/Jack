// Google Home: signing a person in with Google (OAuth) and talking to Google's Home API for them.
//
// Every call is made with one person's own token, so it can only ever reach that person's home.
// Needs GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env (a "Web application" OAuth client in a
// Google Cloud project that has the Home API enabled).

import crypto from 'node:crypto';

export const SCOPE = 'https://www.googleapis.com/auth/home.platform.v2';
const URLS = {
  auth: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  revoke: 'https://oauth2.googleapis.com/revoke',
  home: 'https://home.googleapis.com/mcp',
};

const b64url = (buf) => Buffer.from(buf).toString('base64url');

/** What Google answered when it said no: `status` is the HTTP code, `code` Google's own word for it. */
export class HomeError extends Error {
  constructor(message, { status = 0, code = '' } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class GoogleHome {
  id = 'google_home';
  name = 'Google Home';
  setup = 'It needs GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env (see docs/reference.md).';

  constructor({ clientId = process.env.GOOGLE_CLIENT_ID, clientSecret = process.env.GOOGLE_CLIENT_SECRET, urls = {}, fetcher = fetch } = {}) {
    this.clientId = clientId || '';
    this.clientSecret = clientSecret || '';
    this.urls = { ...URLS, ...urls };
    this.fetch = fetcher;
  }

  get ready() {
    return Boolean(this.clientId && this.clientSecret);
  }

  /**
   * Starts a sign-in: the address the person opens, and what has to be kept until they come back.
   * `state` ties the answer to this sign-in; `verifier` makes a stolen code useless to anyone else.
   */
  startSignIn(redirectUri) {
    const state = b64url(crypto.randomBytes(24));
    const verifier = b64url(crypto.randomBytes(48));
    const url = new URL(this.urls.auth);
    url.search = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: SCOPE,
      state,
      code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()),
      code_challenge_method: 'S256',
      access_type: 'offline', // a refresh token, so they stay connected
      prompt: 'consent', // Google only gives the refresh token when it asks
    }).toString();
    return { url: url.href, state, verifier, redirectUri };
  }

  /** Trades the code Google sent back for tokens: {access, refresh, expiresAt, scope}. */
  finishSignIn(pending, { code, state }) {
    if (!code || !state || state !== pending.state) throw new HomeError('that sign-in does not match the one that was started');
    return this.tokens({ grant_type: 'authorization_code', code, code_verifier: pending.verifier, redirect_uri: pending.redirectUri });
  }

  /** A fresh access token from a refresh token. */
  refresh(refreshToken) {
    return this.tokens({ grant_type: 'refresh_token', refresh_token: refreshToken });
  }

  /** Tells Google to forget the permission: every token of this sign-in stops working. */
  async revoke(token) {
    const r = await this.fetch(this.urls.revoke, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token }), signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new HomeError(`Google answered ${r.status}`, { status: r.status });
  }

  /** Does the Home API answer for this account? Throws Google's reason when it does not. */
  async check(accessToken) {
    if (!(await this.homes(accessToken)).length) throw new HomeError('this Google account has no home in the Google Home app');
  }

  async tokens(body) {
    const r = await this.fetch(this.urls.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: this.clientId, client_secret: this.clientSecret, ...body }),
      signal: AbortSignal.timeout(15000),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.access_token) throw new HomeError(data.error_description || data.error || `Google answered ${r.status}`, { status: r.status, code: data.error || '' });
    return { access: data.access_token, refresh: data.refresh_token || body.refresh_token || null, expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000, scope: data.scope || '' };
  }

  /** Runs one of the Home API's tools for whoever the token belongs to, and returns its answer as an object. */
  async call(accessToken, name, args = {}) {
    const r = await this.fetch(this.urls.home, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      signal: AbortSignal.timeout(20000),
    });
    const text = await r.text();
    const reply = readReply(text);
    const error = reply?.error;
    const result = reply?.result;
    const words = (result?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    if (!r.ok || error) throw new HomeError(error?.message || words || text.slice(0, 300).trim() || `Google answered ${r.status}`, { status: r.status, code: error?.status || String(error?.code ?? '') });
    if (result?.isError) throw new HomeError(words || 'the Home API refused the request', { status: r.status, code: 'tool_error' });
    if (result?.structuredContent) return result.structuredContent;
    try {
      return words ? JSON.parse(words) : {};
    } catch {
      return { text: words };
    }
  }

  homes(token) {
    return this.call(token, 'list_homes').then((d) => d.structures || []);
  }

  /** Every device, room and scene the person can reach, page by page. With view VIEW_FULL, `metadata` says what each can do. */
  async resources(token, args = {}) {
    const out = [];
    out.metadata = [];
    let pageToken;
    for (let page = 0; page < 20; page++) {
      const d = await this.call(token, 'list_home_resources', { ...args, ...(pageToken ? { pageToken } : {}) });
      out.push(...(d.resources || []));
      out.metadata.push(...(d.resourceMetadata || []));
      pageToken = d.nextPageToken;
      if (!pageToken) break;
    }
    return out;
  }

  states(token, args = {}) {
    return this.call(token, 'list_home_states', args).then((d) => d.states || []);
  }

  /** Runs commands: [{id, type, command, parameters}]. Answers per device: [{id, response} or {id, error}]. */
  run(token, homeActionRequests) {
    return this.call(token, 'run_home_actions', { homeActionRequests }).then((d) => d.homeActionResponses || []);
  }
}

/** The JSON-RPC reply in a response body, sent either as plain JSON or as an event stream. */
function readReply(text) {
  try {
    return JSON.parse(text);
  } catch {
    /* an event stream, or not JSON at all */
  }
  let last = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    try {
      const msg = JSON.parse(line.slice(5));
      if (msg.result || msg.error) last = msg;
    } catch {
      /* a line that is not a message */
    }
  }
  return last;
}
