// Per-person connections to outside services (Google Home first), made with OAuth.
//
// Anyone can connect their own account and nobody else's. The sign-in is started by the person
// asking, its address goes to them in private, and what comes back is tied to them. From then on
// their token is only ever used for that service, on their behalf.
//
// A service is an object: { id, name, ready, setup, startSignIn(redirectUri), finishSignIn(pending,
// {code, state}), refresh(refreshToken), revoke(token), check(accessToken) }. To add another one,
// write that object and add() it: signing in, keeping tokens and disconnecting are all here.
//
// Google sends people back to `redirectUri`. By default that is this PC, where a small page
// finishes the job. Someone on another device gets a page that does not open: they copy its
// address and send it to Jack in private, which does the same (see takeMessage).

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import { cfg } from './config.js';
import { logger } from './util.js';

const log = logger('connections');
const SIGN_IN_MS = 15 * 60000;
const html = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (body) => `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${html(cfg.name)}</title><body style="font:18px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem">${body}`;

export class NotConnected extends Error {}

export class Integrations {
  constructor(db, options = {}) {
    this.db = db;
    this.options = { host: '127.0.0.1', port: 8989, redirectUri: '', tunnel: '', tunnelBind: '127.0.0.1', ...cfg.integrations, ...options };
    this.services = new Map();
    this.pending = new Map(); // state -> the sign-in it belongs to
    this.refreshing = new Map(); // one refresh at a time per connection
    this.server = null;
    this.tunnel = null; // the ssh process that brings visitors from a public server to the page here
    this.onChange = null; // (event) told when someone connects or disconnects
  }

  add(service) {
    this.services.set(service.id, service);
    return this;
  }

  get redirectUri() {
    return this.options.redirectUri || `http://127.0.0.1:${this.options.port}/oauth/callback`;
  }

  // ------------------------------------------------------------------ signing in

  /** Starts a sign-in for one person. Returns the address only they should get. */
  async start(userId, name, serviceId) {
    const service = this.services.get(serviceId);
    if (!service?.ready) throw new Error(`${service?.name || serviceId} is not set up here yet. ${service?.setup || ''}`.trim());
    for (const [state, p] of this.pending) if (p.expires < Date.now() || (p.userId === userId && p.service === service)) this.pending.delete(state);
    const started = service.startSignIn(this.redirectUri);
    this.pending.set(started.state, { ...started, userId: String(userId), name, service, expires: Date.now() + SIGN_IN_MS });
    await this.listen();
    return started.url;
  }

  /** The sign-in a state belongs to, while it is still good. */
  waiting(state) {
    const p = this.pending.get(String(state || ''));
    return p && p.expires > Date.now() ? p : null;
  }

  /** Finishes a sign-in with what the service sent back. Nothing is kept unless the account really works. */
  async finish(p, params) {
    this.pending.delete(p.state); // good for one use
    this.quiet();
    if (params.error) throw new Error(params.error === 'access_denied' ? 'access was not allowed' : params.error);
    const tokens = await p.service.finishSignIn(p, params);
    try {
      await p.service.check(tokens.access);
    } catch (e) {
      await p.service.revoke?.(tokens.refresh || tokens.access).catch(() => {});
      throw e;
    }
    if (!tokens.refresh) throw new Error('the service did not allow staying connected');
    this.save(p.userId, p.service.id, tokens);
    log.info(`${p.name} connected ${p.service.name}`);
    this.onChange?.({ type: 'connected', userId: p.userId, name: p.name, service: p.service });
  }

  /**
   * A message that carries the address a sign-in ended on. Returns null when it is not one;
   * otherwise what to answer. Such a message goes no further: not to the model, not to memory.
   */
  async takeMessage(userId, text) {
    const found = String(text || '').match(/https?:\/\/\S*\/oauth\/callback\?\S+/i);
    if (!found) return null;
    let params;
    try {
      params = Object.fromEntries(new URL(found[0].replace(/[>)\]]+$/, '')).searchParams);
    } catch {
      return 'Não consegui ler esse endereço. Copia ele inteiro, do começo ao fim, e manda de novo.';
    }
    const p = this.waiting(params.state);
    if (!p || p.userId !== String(userId)) return 'Esse login não vale mais (ou não foi você que começou). Me pede pra conectar de novo que eu te mando outro link.';
    try {
      await this.finish(p, params);
      return `Pronto, seu ${p.service.name} tá conectado. Só você controla, a não ser que você libere pra alguém.`;
    } catch (e) {
      return this.failed(p, e);
    }
  }

  failed(p, e) {
    log.warn(`${p.name} could not connect ${p.service.name}: ${e.message}`);
    return `Não deu pra conectar seu ${p.service.name}: ${String(e.message).slice(0, 300)}`;
  }

  // ------------------------------------------------------------------ the page people come back to

  /** Listens only while somebody is signing in. */
  listen() {
    this.openTunnel();
    if (this.server) return Promise.resolve();
    return new Promise((resolve) => {
      const server = http.createServer((req, res) => this.serve(req, res).catch((e) => (log.warn('sign-in page:', e.message), res.destroy())));
      server.on('error', (e) => {
        log.warn(`the sign-in page could not start (${e.message}); the address can still be sent in private`);
        if (this.server === server) this.server = null;
        resolve();
      });
      server.listen(this.options.port, this.options.host, resolve);
      server.unref();
      this.server = server;
      this.sweeper = setInterval(() => this.quiet(), 60000);
      this.sweeper.unref();
    });
  }

  /**
   * With `tunnel` set ("user@server"), this PC calls that server over ssh and asks it to pass its own
   * local port on to the page here. Nothing on this PC is opened to the internet, and the line only
   * exists while somebody is signing in. The server's web server sends the public address to that port.
   */
  openTunnel() {
    clearTimeout(this.hangUp);
    const { tunnel, tunnelBind, port } = this.options;
    if (!tunnel || this.tunnel) return;
    const ssh = spawn(
      this.options.ssh || 'ssh',
      ['-N', '-T', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=20', '-o', 'ConnectTimeout=15', '-R', `${tunnelBind}:${port}:127.0.0.1:${port}`, ...String(tunnel).trim().split(/\s+/)],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
    );
    this.tunnel = ssh;
    let said = '';
    ssh.stderr.on('data', (d) => (said = (said + d).slice(-300)));
    const over = (why) => {
      if (this.tunnel !== ssh) return; // hung up on purpose
      this.tunnel = null;
      log.warn(`the line to ${tunnel} dropped (${why}); the address can still be sent in private`);
      if (this.pending.size) setTimeout(() => this.pending.size && this.openTunnel(), 10000).unref();
    };
    ssh.on('error', (e) => over(e.message));
    ssh.on('exit', (code) => over(said.trim() || `ssh ended with ${code}`));
    if (!this.cleanup) process.once('exit', (this.cleanup = () => this.closeTunnel()));
  }

  closeTunnel() {
    const ssh = this.tunnel;
    this.tunnel = null;
    ssh?.kill();
  }

  quiet() {
    for (const [state, p] of this.pending) if (p.expires < Date.now()) this.pending.delete(state);
    if (!this.pending.size && this.tunnel) {
      // the last page still has to get through before the line is cut
      clearTimeout(this.hangUp);
      this.hangUp = setTimeout(() => this.closeTunnel(), 60000);
      this.hangUp.unref();
    }
    if (this.pending.size || !this.server) return;
    clearInterval(this.sweeper);
    this.server.close();
    this.server = null;
  }

  async serve(req, res) {
    const send = (status, body) => res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', Connection: 'close' }).end(page(body));
    const url = new URL(req.url, 'http://localhost');
    const gone = () => send(410, '<p>Esse login expirou. Pede pro Jack conectar de novo.</p>'.replace('Jack', html(cfg.name)));
    if (req.method === 'GET' && url.pathname.endsWith('/oauth/callback')) {
      const p = this.waiting(url.searchParams.get('state'));
      if (!p) return gone();
      p.params = Object.fromEntries(url.searchParams);
      // Whoever approved it sees whose Discord account it goes to before anything is connected: a
      // sign-in address passed on to someone else must not quietly hand over that person's home.
      return send(200, `<h2>Conectar ${html(p.service.name)}?</h2><p>A conta que você acabou de autorizar vai ser controlada por <b>${html(p.name)}</b> no Discord. Se não é você, fecha esta página.</p>
        <form method="post" action="confirm"><input type="hidden" name="state" value="${html(p.state)}"><button style="font:inherit;padding:.6rem 1.2rem">Conectar</button></form>`);
    }
    if (req.method === 'POST' && url.pathname.endsWith('/oauth/confirm')) {
      let body = '';
      for await (const chunk of req) if ((body += chunk).length > 4096) return send(413, '');
      const p = this.waiting(new URLSearchParams(body).get('state'));
      if (!p?.params) return gone();
      try {
        await this.finish(p, p.params);
        return send(200, `<h2>Pronto!</h2><p>Seu ${html(p.service.name)} tá conectado. Pode fechar esta página.</p>`);
      } catch (e) {
        return send(400, `<p>${html(this.failed(p, e))}</p>`);
      }
    }
    return send(404, '');
  }

  // ------------------------------------------------------------------ keeping and using tokens

  // Tokens are encrypted with a key made from the service's own secret, which is in .env: the
  // database alone (a copy, a backup) gives nobody access.
  key(service) {
    return Buffer.from(crypto.hkdfSync('sha256', service.clientSecret || '', service.id, 'jack integration tokens', 32));
  }

  save(userId, serviceId, tokens) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', this.key(this.services.get(serviceId)), iv);
    c.setAAD(Buffer.from(`${userId}:${serviceId}`)); // a row moved to another person does not open
    const sealed = Buffer.concat([c.update(JSON.stringify(tokens), 'utf8'), c.final()]);
    this.db.run(
      `INSERT INTO integrations (user_id, service, secret, linked_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, service) DO UPDATE SET secret = excluded.secret, expired = 0`,
      String(userId), serviceId, Buffer.concat([iv, c.getAuthTag(), sealed]).toString('base64'), Date.now(),
    );
  }

  open(userId, serviceId) {
    const row = this.db.get('SELECT * FROM integrations WHERE user_id = ? AND service = ?', String(userId), serviceId);
    if (!row || row.expired) return null;
    try {
      const raw = Buffer.from(row.secret, 'base64');
      const d = crypto.createDecipheriv('aes-256-gcm', this.key(this.services.get(serviceId)), raw.subarray(0, 12));
      d.setAAD(Buffer.from(`${userId}:${serviceId}`));
      d.setAuthTag(raw.subarray(12, 28));
      return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8'));
    } catch {
      return null; // the secret in .env changed: they have to sign in again
    }
  }

  /** 'connected', 'expired' (they have to sign in again) or null. */
  status(userId, serviceId) {
    if (!this.services.has(serviceId) || !this.db.get('SELECT 1 AS x FROM integrations WHERE user_id = ? AND service = ?', String(userId), serviceId)) return null;
    return this.open(userId, serviceId) ? 'connected' : 'expired';
  }

  /** A working access token for one person's account, renewed when it is about to run out. */
  async token(userId, serviceId, { renew = false } = {}) {
    const service = this.services.get(serviceId);
    const kept = service && this.open(userId, serviceId);
    if (!kept) throw new NotConnected(`${service?.name || serviceId} is not connected (or has to be connected again)`);
    if (!renew && kept.expiresAt > Date.now() + 60000) return kept.access;
    const id = `${userId}:${serviceId}`;
    if (!this.refreshing.has(id)) {
      const work = service
        .refresh(kept.refresh)
        .then((t) => {
          // disconnected while this was on its way: do not bring it back
          if (this.open(userId, serviceId)) this.save(userId, serviceId, { ...t, refresh: t.refresh || kept.refresh });
          return t.access;
        })
        .catch((e) => {
          if (e.code !== 'invalid_grant') throw e;
          this.db.run('UPDATE integrations SET expired = 1 WHERE user_id = ? AND service = ?', String(userId), serviceId);
          throw new NotConnected(`the connection to ${service.name} ran out and has to be made again`);
        })
        .finally(() => this.refreshing.delete(id));
      this.refreshing.set(id, work);
    }
    return this.refreshing.get(id);
  }

  /** Disconnects a person's account here, and tells the service to forget the permission. */
  async disconnect(userId, serviceId) {
    const service = this.services.get(serviceId);
    const kept = service && this.open(userId, serviceId);
    const had = this.db.run('DELETE FROM integrations WHERE user_id = ? AND service = ?', String(userId), serviceId).changes > 0;
    if (!had) return null;
    const revoked = kept ? await service.revoke(kept.refresh).then(() => true, () => false) : false;
    this.onChange?.({ type: 'disconnected', userId: String(userId), service });
    return { revoked };
  }
}
