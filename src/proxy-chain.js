import { isIP, isIPv4 } from 'node:net';

/**
 * Who is calling, when reverse proxies stand in front of this process. Every proxy appends the
 * address it accepted the connection from to `X-Forwarded-For`, so only the entries written by the
 * operator's own proxies, the last `TRUST_PROXY_HOPS` ones, are evidence; everything left of them
 * was sent by the client and may say anything. The client address is therefore the entry the
 * outermost trusted proxy appended: the `hops`-th from the right.
 *
 * - `hops` 0: no proxy, the header is ignored and the socket address is the client.
 * - fewer entries than `hops`, or a trusted entry that is not an address: the request did not come
 *   through the configured chain, so none of its forwarding headers are believed and the socket
 *   address is the client.
 *
 * A hop count cannot prove that a request passed the proxies: with `TRUST_PROXY_HOPS` above 0 the
 * port must be reachable through them only. The gateway has no service-core dependency, so this is
 * its own copy of core's `src/proxy-chain.js`; a change to the rules belongs in both.
 */
export class ProxyChain {
  /** Upper bound of `TRUST_PROXY_HOPS`. */
  static MAX_HOPS = 10;
  static #FORWARDED = /** @type {const} */ (['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-real-ip', 'forwarded']);

  /**
   * The entries the trusted proxies appended, outermost first (the first one is the client), or
   * `null` when the header does not hold a complete chain.
   * @param {string|string[]|null|undefined} header `X-Forwarded-For` as received.
   * @param {number} hops
   * @returns {string[]|null}
   */
  static trusted(header, hops) {
    ProxyChain.assertHops(hops);
    if (hops === 0 || header === undefined || header === null) return null;
    const entries = String(header).split(',');
    if (entries.length < hops) return null;
    const chain = entries.slice(-hops).map(ProxyChain.#address);
    return chain.every((a) => a !== '') ? chain : null;
  }

  /**
   * Cut the forwarding headers of an incoming request down to what the trusted proxies vouch for, in
   * place, before anything reads them: `X-Forwarded-For` keeps exactly the trusted entries; a request
   * without a complete chain loses every forwarding header.
   * @param {import('node:http').IncomingHttpHeaders} headers @param {number} hops
   */
  static normalize(headers, hops) {
    if (hops === 0) return; // nothing reads them
    const chain = ProxyChain.trusted(headers['x-forwarded-for'], hops);
    if (chain) headers['x-forwarded-for'] = chain.join(', ');
    else for (const name of ProxyChain.#FORWARDED) delete headers[name];
  }

  /**
   * Fastify's `trustProxy` for this hop count. A function, because Fastify deliberately trusts
   * nobody when given a number; it is sound only together with {@link normalize}.
   * @param {number} hops
   * @returns {false|((address: string, hop: number) => boolean)}
   */
  static trustProxy(hops) {
    ProxyChain.assertHops(hops);
    return hops > 0 && ((_address, hop) => hop < hops);
  }

  /** @param {number} hops */
  static assertHops(hops) {
    if (!Number.isInteger(hops) || hops < 0 || hops > ProxyChain.MAX_HOPS) throw new TypeError(`trustProxyHops must be an integer from 0 to ${ProxyChain.MAX_HOPS}`);
  }

  /** One entry as a bare address (some proxies append `ip:port`), or '' when it is none. @param {string} entry */
  static #address(entry) {
    const s = entry.trim();
    if (isIP(s)) return s;
    const v6 = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(s);
    if (v6) return isIP(v6[1]) === 6 ? v6[1] : '';
    const v4 = /^([\d.]+):\d{1,5}$/.exec(s);
    return v4 && isIPv4(v4[1]) ? v4[1] : '';
  }
}
