import { isIP, isIPv4 } from 'node:net';

/** A `TRUSTED_PROXIES` entry that cannot be used; the message says why. */
export class ProxyListError extends TypeError {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'ProxyListError';
  }
}

/**
 * Who is calling, when reverse proxies stand in front of this process. Every proxy appends the
 * address it accepted the connection from to `X-Forwarded-For`, so an entry is evidence only when the
 * address that wrote it is one of the operator's own proxies. `TRUSTED_PROXIES` lists those: single
 * addresses and CIDR ranges, IPv4 and IPv6.
 *
 * - The socket peer is not listed (or the list is empty): the request did not come through a proxy.
 *   All its forwarding headers are removed and the socket address is the client.
 * - The peer is listed: the header is read from right to left for as long as the address reached is
 *   itself listed. The client is the first address that is not; when every entry is listed it is the
 *   leftmost one. An entry that is not an address ends the walk at the address that wrote it.
 * - The peer is listed but the header is missing, or its last entry is not an address: the peer did not
 *   forward for anyone. It is the client itself, and its other forwarding headers are removed too.
 *
 * There is no hop count: the list alone says where the walk ends, for chains of any and of differing
 * length. In return it must name proxies only. An address clients connect from (an office network, a
 * container network's bridge gateway) that is listed can claim any other address.
 *
 * Addresses are compared by value: `::ffff:10.0.0.1` is `10.0.0.1`, IPv6 in any spelling is the same
 * address, a zone (`%eth0`) is ignored. Host names are not resolved: the answer could change, or be
 * changed, while the process runs.
 *
 * The gateway has no dependency on atc-service-core, so this is its own copy of core's `ProxyChain`; a
 * change is made in both, together with the case table `test/fixtures/proxy-cases.json` both suites run.
 */
export class ProxyChain {
  /** Widest accepted ranges. Anything wider holds public addresses of strangers and would trust them. */
  static MIN_PREFIX = Object.freeze({ 4: 8, 6: 7 });
  static #FORWARDED = /** @type {const} */ (['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-real-ip', 'forwarded']);

  /** @type {{ family: 4|6, shift: bigint, network: bigint }[]} */
  #ranges = [];

  /** @param {readonly string[]} trustedProxies Addresses and CIDR ranges; `[]` = no proxy in front. */
  constructor(trustedProxies) {
    if (!Array.isArray(trustedProxies)) throw new TypeError('trustedProxies must be an array of addresses and CIDR ranges ([] = no proxy)');
    /** @type {string[]} The list in canonical spelling, without repetitions. */
    this.trustedProxies = [];
    for (const entry of trustedProxies) {
      const range = ProxyChain.#range(entry);
      if (this.trustedProxies.includes(range.text)) continue;
      this.trustedProxies.push(range.text);
      this.#ranges.push(range);
    }
  }

  /**
   * Whether an address (a socket peer, a header entry) is one of the listed proxies.
   * @param {string|null|undefined} address
   */
  trusts(address) {
    const text = ProxyChain.canonical(address);
    if (text === null) return false;
    const family = isIPv4(text) ? 4 : 6;
    const value = ProxyChain.#value(text);
    return this.#ranges.some((r) => r.family === family && value >> r.shift === r.network);
  }

  /**
   * The entries that count, outermost first (the first one is the client), or `null` when the request
   * was not forwarded by a listed proxy.
   * @param {string|string[]|null|undefined} header `X-Forwarded-For` as received.
   * @param {string|null|undefined} peer The socket's remote address.
   * @returns {string[]|null}
   */
  chain(header, peer) {
    if (header === undefined || header === null || !this.trusts(peer)) return null;
    /** @type {string[]} */
    const chain = [];
    const entries = String(header).split(',');
    for (let i = entries.length - 1; i >= 0; i--) {
      const address = ProxyChain.#entry(entries[i]);
      if (address === null) break;
      chain.push(address);
      if (!this.trusts(address)) break;
    }
    return chain.length ? chain.reverse() : null;
  }

  /**
   * The client address for a caller without Fastify (the console).
   * @param {string|string[]|null|undefined} header @param {string} peer
   */
  clientAddress(header, peer) {
    return this.chain(header, peer)?.[0] ?? peer;
  }

  /**
   * Cut the forwarding headers of an incoming request down to what the listed proxies vouch for, in
   * place, before anything reads them: `X-Forwarded-For` keeps exactly the entries of {@link chain}; a
   * request no listed proxy forwarded loses every forwarding header.
   * @param {import('node:http').IncomingHttpHeaders} headers @param {string|null|undefined} peer
   */
  normalize(headers, peer) {
    const chain = this.chain(headers['x-forwarded-for'], peer);
    if (chain) headers['x-forwarded-for'] = chain.join(', ');
    else for (const name of ProxyChain.#FORWARDED) delete headers[name];
  }

  /**
   * Fastify's `trustProxy` for this list; used together with {@link normalize}, which removes the
   * headers this alone would leave readable.
   * @returns {false|((address: string) => boolean)}
   */
  trustProxy() {
    return this.#ranges.length > 0 && ((address) => this.trusts(address));
  }

  /**
   * One spelling per address: IPv4 dotted, IPv6 compressed lower case without a zone, an IPv4-mapped
   * address as IPv4. `null` when the text is not an address.
   * @param {string|null|undefined} address
   * @returns {string|null}
   */
  static canonical(address) {
    if (typeof address !== 'string') return null;
    const family = isIP(address);
    if (family === 0) return null;
    if (family === 4) return address;
    const text = new URL(`http://[${address.split('%', 1)[0]}]/`).hostname.slice(1, -1);
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(text);
    if (!mapped) return text;
    const [high, low] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }

  /** A header entry as a canonical address (some proxies append `ip:port`), or `null`. @param {string} entry */
  static #entry(entry) {
    const s = entry.trim();
    const v6 = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(s);
    if (v6) return isIP(v6[1]) === 6 ? ProxyChain.canonical(v6[1]) : null;
    const v4 = /^([\d.]+):\d{1,5}$/.exec(s);
    return ProxyChain.canonical(v4 ? v4[1] : s);
  }

  /**
   * One list entry. Refuses what is not an address or range, a range with host bits set (`10.0.0.5/24`
   * is a typo for one of two things), and one so wide that it trusts strangers.
   * @param {unknown} entry
   * @returns {{ text: string, family: 4|6, shift: bigint, network: bigint }}
   */
  static #range(entry) {
    const m = typeof entry === 'string' ? /^([^/%]+)(?:\/(\d{1,3}))?$/.exec(entry.trim()) : null;
    const address = m && ProxyChain.canonical(m[1]);
    if (!m || !address) throw new ProxyListError(`"${entry}" is not an IP address or CIDR range (host names are not resolved)`);
    const family = isIPv4(address) ? 4 : 6;
    const width = family === 4 ? 32 : 128;
    let prefix = m[2] === undefined ? width : Number(m[2]);
    // `::ffff:10.0.0.0/104` is 10.0.0.0/8 written as IPv6.
    if (m[2] !== undefined && family === 4 && m[1].includes(':')) prefix -= 96;
    if (prefix > width) throw new ProxyListError(`"${entry}" has a prefix longer than /${width}`);
    if (prefix < ProxyChain.MIN_PREFIX[family]) throw new ProxyListError(`"${entry}" is wider than /${ProxyChain.MIN_PREFIX[family]} and would trust strangers; list the proxies only`);
    const shift = BigInt(width - prefix);
    const value = ProxyChain.#value(address);
    if (value === 0n) throw new ProxyListError(`"${entry}" is the unspecified address, which no proxy connects from`);
    if ((value >> shift) << shift !== value) throw new ProxyListError(`"${entry}" is an address inside a /${prefix} range; write the address alone, or the range's first address`);
    return { text: prefix === width ? address : `${address}/${prefix}`, family, shift, network: value >> shift };
  }

  /** The numeric value of a canonical address. @param {string} text */
  static #value(text) {
    if (isIPv4(text)) return text.split('.').reduce((n, part) => (n << 8n) | BigInt(part), 0n);
    const [head, tail] = text.split('::').map((s) => (s === '' ? [] : s.split(':')));
    const groups = tail === undefined ? head : [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail];
    return groups.reduce((n, group) => (n << 16n) | BigInt(`0x${group}`), 0n);
  }
}
