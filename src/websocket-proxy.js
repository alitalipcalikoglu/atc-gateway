import { STATUS_CODES } from 'node:http';
import { RouteTable } from './route-table.js';

/** @typedef {import('./types.js').Route} Route */
/** @typedef {import('./upstream-pool.js').Upstream} Upstream */
/** @typedef {import('./upstream-pool.js').UpstreamPool} UpstreamPool */
/** @typedef {import('node:stream').Duplex} Duplex */

/**
 * Forwards an admitted WebSocket handshake to an upstream with `node:http` (the `upgrade` event of an
 * outgoing request), relays the upstream's `101` and then pipes both sockets until either end closes.
 * No frame parsing: the gateway only guards the handshake. Open connections are tracked so shutdown
 * can close them and `/metrics` can report them (`gateway_ws_connections`).
 */
export class WebSocketProxy {
  static STRIP_FROM_UPSTREAM = new Set(['server', 'x-powered-by']);

  /**
   * @param {import('./proxy.js').Proxy} proxy  Builds the upstream header set (hygiene, identity, rewrite rules).
   * @param {import('./metrics.js').Metrics} metrics
   */
  constructor(proxy, metrics) {
    this.proxy = proxy;
    this.metrics = metrics;
    /** @type {Set<{ client: Duplex, upstream: Duplex|null }>} */
    this.open = new Set();
  }

  /**
   * Writes a plain HTTP refusal to a handshake socket and closes it.
   * @param {Duplex} socket
   * @param {number} status
   * @param {{ code: string, message: string }} error
   * @param {Record<string, string>} [headers]
   */
  static refuse(socket, status, error, headers = {}) {
    if (socket.destroyed) return;
    const body = JSON.stringify({ error });
    const lines = [`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? 'Error'}`, 'content-type: application/json; charset=utf-8', `content-length: ${Buffer.byteLength(body)}`, 'connection: close'];
    for (const [k, v] of Object.entries(headers)) if (/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(k)) lines.push(`${k}: ${String(v).replace(/[\r\n]/g, '')}`);
    socket.end(`${lines.join('\r\n')}\r\n\r\n${body}`);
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
        WebSocketProxy.refuse(socket, 503, { code: 'NO_UPSTREAM', message: 'no upstream available' }, { 'retry-after': String(Math.max(1, Math.ceil(pool.cooldownMs / 1000))) });
        close();
        return resolve({ status: 503 });
      }
      const { upstream, attempt } = picked;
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
        WebSocketProxy.refuse(socket, 500, { code: 'INTERNAL_ERROR', message: 'internal error' });
        close();
        return resolve({ status: 500, upstream: upstream.origin });
      }
      let settled = false;
      const timer = setTimeout(() => req.destroy(Object.assign(new Error(`upstream did not answer the handshake within ${timeoutMs}ms`), { code: 'TIMEOUT' })), timeoutMs);
      timer.unref();
      // The client leaving before the upstream answered ends the attempt too.
      const onClientGone = () => { if (!settled) req.destroy(Object.assign(new Error('client closed during the handshake'), { code: 'CLIENT_GONE' })); };
      socket.once('close', onClientGone);
      socket.once('end', onClientGone);
      socket.read(0); // nobody reads a handshake socket, and only a read notices that the client hung up; data stays buffered
      const settle = () => { settled = true; clearTimeout(timer); socket.off('close', onClientGone); socket.off('end', onClientGone); };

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
        const entry = { client: socket, upstream: upSocket };
        this.open.add(entry);
        this.metrics.wsOpened(route.id);
        let ended = false;
        const end = () => {
          if (ended) return;
          ended = true;
          this.open.delete(entry);
          this.metrics.wsClosed(route.id);
          socket.destroy();
          upSocket.destroy();
          close();
        };
        for (const s of [socket, upSocket]) { s.on('close', end); s.on('error', end); s.on('end', end); }
        upSocket.pipe(socket);
        socket.pipe(upSocket);
        resolve({ status: 101, upstream: upstream.origin });
      });

      req.on('response', (res) => {
        // The upstream declined the upgrade: relay its answer as is and close.
        settle();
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
          const body = Buffer.concat(chunks);
          if (!socket.destroyed) socket.end(Buffer.concat([Buffer.from(`${lines.join('\r\n')}\r\ncontent-length: ${body.length}\r\n\r\n`), body]));
          close();
          resolve({ status, upstream: upstream.origin });
        });
        res.on('error', () => { socket.destroy(); close(); resolve({ status: 502, upstream: upstream.origin }); });
      });

      req.on('error', (err) => {
        settle();
        const code = /** @type {{ code?: string }} */ (err).code;
        if (code === 'CLIENT_GONE') { pool.release(upstream, attempt, { onTransition }); socket.destroy(); close(); return resolve({ status: 499, upstream: upstream.origin }); }
        hooks.onUpstreamError(upstream, err);
        pool.fail(upstream, attempt, { onTransition });
        const timedOut = code === 'TIMEOUT';
        WebSocketProxy.refuse(socket, timedOut ? 504 : 502, timedOut ? { code: 'UPSTREAM_TIMEOUT', message: err.message } : { code: 'UPSTREAM_UNREACHABLE', message: 'upstream unreachable' });
        close();
        resolve({ status: timedOut ? 504 : 502, upstream: upstream.origin });
      });
      req.end();
    });
  }

  /** Closes every open tunnel (shutdown). */
  closeAll() {
    for (const e of this.open) { e.client.destroy(); e.upstream?.destroy(); }
  }

  get size() {
    return this.open.size;
  }
}
