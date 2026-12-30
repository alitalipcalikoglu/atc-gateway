import { STATUS_CODES } from 'node:http';
import { RouteTable } from './route-table.js';

/** @typedef {import('./types.js').Route} Route */
/** @typedef {import('./upstream-pool.js').Upstream} Upstream */
/** @typedef {import('./upstream-pool.js').UpstreamPool} UpstreamPool */
/** @typedef {import('node:stream').Duplex} Duplex */

/**
 * Forwards an admitted WebSocket handshake to an upstream with `node:http` (the `upgrade` event of an
 * outgoing request), relays the upstream's `101` and then pipes both sockets. No frame parsing: the
 * gateway only guards the handshake.
 *
 * When one end finishes, what it sent is still delivered to the other, however slowly that one reads,
 * and the other's last words travel back; then both close. From the first end on this may take
 * `halfCloseMs` in all, after which both sockets are destroyed. The same limit holds for a refused
 * handshake whose client neither reads nor hangs up.
 *
 * Nothing but this class ends an upgraded socket: the HTTP server no longer tracks it, yet waits for it
 * when it closes. So each one is held here, as a pending handshake, a tunnel or a refused socket, and
 * {@link closeAll} ends them all.
 */
export class WebSocketProxy {
  /** Longest a tunnel lives after one of its ends finished. */
  static HALF_CLOSE_MS = 30_000;
  /** What a socket refused during shutdown gets to read its answer. */
  static CLOSING_MS = 1_000;
  static STRIP_FROM_UPSTREAM = new Set(['server', 'x-powered-by']);

  /**
   * @param {import('./proxy.js').Proxy} proxy  Builds the upstream header set (hygiene, identity, rewrite rules).
   * @param {import('./metrics.js').Metrics} metrics
   * @param {{ halfCloseMs?: number }} [o]
   */
  constructor(proxy, metrics, { halfCloseMs = WebSocketProxy.HALF_CLOSE_MS } = {}) {
    this.proxy = proxy;
    this.metrics = metrics;
    this.halfCloseMs = halfCloseMs;
    /** @type {Set<{ client: Duplex, upstream: Duplex }>} */
    this.open = new Set();
    /** Handshakes waiting for their upstream. @type {Set<import('node:http').ClientRequest>} */
    this.pending = new Set();
    /** Refused client sockets that have not closed yet. @type {Set<Duplex>} */
    this.refused = new Set();
    this.closing = false;
  }

  /**
   * Writes a plain HTTP refusal to a handshake socket and closes it.
   * @param {Duplex} socket
   * @param {number} status
   * @param {{ code: string, message: string }} error
   * @param {Record<string, string>} [headers]
   */
  refuse(socket, status, error, headers = {}) {
    if (socket.destroyed) return;
    const body = JSON.stringify({ error });
    const lines = [`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? 'Error'}`, 'content-type: application/json; charset=utf-8', `content-length: ${Buffer.byteLength(body)}`, 'connection: close'];
    for (const [k, v] of Object.entries(headers)) if (/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(k)) lines.push(`${k}: ${String(v).replace(/[\r\n]/g, '')}`);
    this.#finish(socket, `${lines.join('\r\n')}\r\n\r\n${body}`);
  }

  /** Sends the last bytes of a handshake that opened no tunnel, and sees the socket closed. @param {Duplex} socket @param {string|Buffer} answer */
  #finish(socket, answer) {
    this.refused.add(socket);
    const timer = setTimeout(() => socket.destroy(), this.closing ? WebSocketProxy.CLOSING_MS : this.halfCloseMs);
    timer.unref();
    socket.once('close', () => { clearTimeout(timer); this.refused.delete(socket); });
    socket.on('error', () => socket.destroy());
    socket.resume(); // what the client still sends is dropped; unread it would keep its end from being seen
    socket.end(answer);
  }

  /**
   * @param {{ request: import('./types.js').EdgeRequest, socket: Duplex, head: Buffer, route: Route, pool: UpstreamPool, extra: Record<string, string>, timeoutMs: number }} o
   * @param {{ onBreakerTransition: (u: Upstream, from: string, to: string) => void, onUpstreamError: (u: Upstream, err: Error) => void, onClose: () => void }} hooks
   *   `onClose` runs exactly once, when the handshake failed or the connection ended.
   * @returns {Promise<{ status: number, upstream?: string }>} The handshake outcome (101 when the tunnel is open).
   */
  connect({ request, socket, head, route, pool, extra, timeoutMs }, hooks) {
    return new Promise((resolve) => {
      let closed = false;
      const close = () => { if (!closed) { closed = true; hooks.onClose(); } };
      const onTransition = (/** @type {Upstream} */ u, /** @type {import('./upstream-pool.js').Transition} */ t) => hooks.onBreakerTransition(u, t.from, t.to);
      const picked = pool.next({ onTransition, failFast: route.failFast });
      if (!picked) {
        this.refuse(socket, 503, { code: 'NO_UPSTREAM', message: 'no upstream available' }, { 'retry-after': String(Math.max(1, Math.ceil(pool.cooldownMs / 1000))) });
        close();
        return resolve({ status: 503 });
      }
      const { upstream, attempt } = picked;
      if (this.closing) {
        pool.release(upstream, attempt, { onTransition });
        this.refuse(socket, 503, { code: 'SHUTTING_DOWN', message: 'the gateway is shutting down' });
        close();
        return resolve({ status: 503 });
      }
      const path = RouteTable.rewrite(route, request.url.split('?')[0]) + (request.url.includes('?') ? request.url.slice(request.url.indexOf('?')) : '');
      /** @type {import('node:http').ClientRequest} */
      let req;
      try {
        const headers = this.proxy.requestHeaders(request, route, upstream, extra);
        headers.connection = 'Upgrade';
        headers.upgrade = 'websocket';
        // No agent: an upgraded socket leaves the pool anyway; a fresh connection per tunnel.
        req = upstream.request({ method: 'GET', path, headers, agent: false, ...upstream.tlsOptions });
      } catch {
        // A header value HTTP cannot carry. Not the upstream's doing, and not a reason to leave the socket open.
        pool.release(upstream, attempt, { onTransition });
        this.refuse(socket, 500, { code: 'INTERNAL_ERROR', message: 'internal error' });
        close();
        return resolve({ status: 500, upstream: upstream.origin });
      }
      this.pending.add(req);
      let settled = false;
      const timer = setTimeout(() => req.destroy(Object.assign(new Error(`upstream did not answer the handshake within ${timeoutMs}ms`), { code: 'TIMEOUT' })), timeoutMs);
      timer.unref();
      // The client leaving before the upstream answered ends the attempt too.
      const onClientGone = () => { if (!settled) req.destroy(Object.assign(new Error('client closed during the handshake'), { code: 'CLIENT_GONE' })); };
      socket.once('close', onClientGone);
      socket.once('end', onClientGone);
      socket.read(0); // nobody reads a handshake socket, and only a read notices that the client hung up; data stays buffered
      const settle = () => { settled = true; clearTimeout(timer); this.pending.delete(req); socket.off('close', onClientGone); socket.off('end', onClientGone); };

      req.on('upgrade', (res, upSocket, upHead) => {
        settle();
        pool.succeed(upstream, attempt, { onTransition });
        if (socket.destroyed) { upSocket.destroy(); close(); return resolve({ status: 499, upstream: upstream.origin }); }
        const lines = ['HTTP/1.1 101 Switching Protocols'];
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
          if (!WebSocketProxy.STRIP_FROM_UPSTREAM.has(res.rawHeaders[i].toLowerCase())) lines.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}`);
        }
        lines.push(`via: 1.1 ${this.proxy.serverName}`, `x-request-id: ${request.id}`);
        socket.write(`${lines.join('\r\n')}\r\n\r\n`);
        if (upHead.length) socket.write(upHead);
        if (head.length) upSocket.write(head);
        this.#tunnel(socket, upSocket, route.id, close);
        resolve({ status: 101, upstream: upstream.origin });
      });

      req.on('response', (res) => {
        // The upstream declined the upgrade: relay its answer as is and close. The answer has to end within the
        // handshake's time as well, so the timer runs on.
        settled = true;
        const status = res.statusCode ?? 502;
        if (status >= 500) { hooks.onUpstreamError(upstream, new Error(`upstream responded ${status}`)); pool.fail(upstream, attempt, { onTransition }); } else pool.succeed(upstream, attempt, { onTransition });
        const lines = [`HTTP/1.1 ${status} ${res.statusMessage || STATUS_CODES[status] || ''}`];
        for (let i = 0; i < res.rawHeaders.length; i += 2) {
          const k = res.rawHeaders[i].toLowerCase();
          if (k !== 'connection' && k !== 'transfer-encoding' && k !== 'content-length' && !WebSocketProxy.STRIP_FROM_UPSTREAM.has(k)) lines.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}`);
        }
        lines.push('connection: close', `via: 1.1 ${this.proxy.serverName}`);
        /** @type {Buffer[]} */
        const chunks = [];
        let size = 0;
        res.on('data', (c) => { size += c.length; if (size <= 65_536) chunks.push(c); });
        res.on('end', () => {
          settle();
          const body = Buffer.concat(chunks);
          if (!socket.destroyed) this.#finish(socket, Buffer.concat([Buffer.from(`${lines.join('\r\n')}\r\ncontent-length: ${body.length}\r\n\r\n`), body]));
          close();
          resolve({ status, upstream: upstream.origin });
        });
        res.on('error', () => { settle(); socket.destroy(); close(); resolve({ status: 502, upstream: upstream.origin }); });
      });

      req.on('error', (err) => {
        if (settled) return; // the upstream had answered; its response reports the rest
        settle();
        const code = /** @type {{ code?: string }} */ (err).code;
        if (code === 'SHUTTING_DOWN') {
          pool.release(upstream, attempt, { onTransition });
          this.refuse(socket, 503, { code, message: err.message });
          close();
          return resolve({ status: 503, upstream: upstream.origin });
        }
        if (code === 'CLIENT_GONE') { pool.release(upstream, attempt, { onTransition }); socket.destroy(); close(); return resolve({ status: 499, upstream: upstream.origin }); }
        hooks.onUpstreamError(upstream, err);
        pool.fail(upstream, attempt, { onTransition });
        const timedOut = code === 'TIMEOUT';
        this.refuse(socket, timedOut ? 504 : 502, timedOut ? { code: 'UPSTREAM_TIMEOUT', message: err.message } : { code: 'UPSTREAM_UNREACHABLE', message: 'upstream unreachable' });
        close();
        resolve({ status: timedOut ? 504 : 502, upstream: upstream.origin });
      });
      req.end();
    });
  }

  /**
   * Pipes two sockets into each other and sees both closed.
   * @param {Duplex} client @param {Duplex} upstream @param {string} routeId @param {() => void} onClose
   */
  #tunnel(client, upstream, routeId, onClose) {
    const entry = { client, upstream };
    this.open.add(entry);
    this.metrics.wsOpened(routeId);
    /** @type {NodeJS.Timeout|undefined} */
    let deadline;
    let left = 2;
    const destroy = () => { client.destroy(); upstream.destroy(); };
    const bound = () => {
      deadline ??= setTimeout(destroy, this.halfCloseMs);
      deadline.unref();
    };
    // Node ends a client socket by itself when its peer does, although the client may still be sending.
    /** @type {import('node:net').Socket} */ (upstream).allowHalfOpen = true;
    // Piped before anything else listens: pipe() pauses its source when the target closes, and that has to
    // come before the resume() below.
    client.pipe(upstream);
    upstream.pipe(client);
    for (const [from, to] of [[client, upstream], [upstream, client]]) {
      from.on('error', () => from.destroy());
      from.once('end', bound); // pipe() ends the other side once everything read is written to it
      from.once('close', () => {
        left -= 1;
        if (left === 0) {
          clearTimeout(deadline);
          this.open.delete(entry);
          this.metrics.wsClosed(routeId);
          onClose();
          return;
        }
        // Gone without an orderly end, or done: the other side still gets what is buffered for it, and
        // what it sends is read to its end, since closing on unread bytes would reset the connection.
        bound();
        to.end();
        to.resume();
      });
    }
  }

  /** Ends every handshake, tunnel and refused socket (shutdown); a later handshake is refused. */
  closeAll() {
    this.closing = true;
    for (const req of this.pending) req.destroy(Object.assign(new Error('the gateway is shutting down'), { code: 'SHUTTING_DOWN' }));
    for (const e of this.open) { e.client.destroy(); e.upstream.destroy(); }
    for (const socket of this.refused) setTimeout(() => socket.destroy(), WebSocketProxy.CLOSING_MS).unref();
  }

  get size() {
    return this.open.size;
  }
}
