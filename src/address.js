import { isIPv4, isIPv6 } from 'node:net';

/** What a client address counts as when requests are limited per client. */
export class Address {
  /**
   * The party behind an address: an IPv4 address itself, an IPv6 address its /64. One subscriber is
   * given at least a /64 and can use a new address of it for every request, so a limit per full
   * address would limit nothing. An IPv4 address in IPv6 notation counts as the IPv4 address.
   * Logs, audit events and forwarded headers keep the full address.
   * @param {string} ip
   * @returns {string} `203.0.113.7`, `2001:db8:1:2::/64`; anything that is no address comes back as it is.
   */
  static limitKey(ip) {
    const plain = ip.split('%', 1)[0];
    if (isIPv4(plain) || !isIPv6(plain)) return ip;
    // The URL parser writes every spelling (upper case, zeros, a dotted tail) the same way.
    const [head, tail] = new URL(`http://[${plain}]/`).hostname.slice(1, -1).split('::');
    const left = head ? head.split(':') : [];
    const right = tail ? tail.split(':') : [];
    const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
    if (groups.slice(0, 5).every((g) => g === '0') && groups[5] === 'ffff') {
      const [a, b] = [parseInt(groups[6], 16), parseInt(groups[7], 16)];
      return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
    }
    return `${groups.slice(0, 4).join(':')}::/64`;
  }
}
