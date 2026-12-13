import { ConfigError } from './config.js';

/** @typedef {import('./types.js').HeaderRules} HeaderRules */
/** @typedef {{ remoteAddr: string, requestId: string, host: string, 'jwt.sub': string }} HeaderVars */

/**
 * Per-route header rewrite rules from routes.json:
 * `headers: { request: { set, remove, append }, response: { set, remove } }`.
 * Values may carry `${remoteAddr}`, `${requestId}`, `${host}` and `${jwt.sub}`. Headers the gateway
 * owns (forwarding chain, request id, trace, identity, framing) cannot be touched, so a rule can never
 * forge the identity an upstream trusts or break the message framing.
 */
export class HeaderRewriter {
  static VARS = new Set(['remoteAddr', 'requestId', 'host', 'jwt.sub']);
  static NAME = /^[!#$%&'*+.^_`|~0-9a-z-]{1,100}$/;
  static FRAMING = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'proxy-connection', 'content-length', 'host']);
  static GATEWAY_OWNED = new Set(['x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'x-real-ip', 'x-client-ip', 'x-client-user-agent', 'x-request-id', 'traceparent', 'via']);
  static SECTION_FIELDS = { request: new Set(['set', 'remove', 'append']), response: new Set(['set', 'remove']) };
  static MAX_RULES = 50;

  /**
   * @param {import('./route-table.js').Validator} v
   * @param {unknown} raw
   * @param {string} where
   * @param {{ auth: string, injectsKey: boolean }} route
   * @returns {HeaderRules}
   */
  static parse(v, raw, where, route) {
    const o = v.object(raw, where);
    v.only(o, new Set(['request', 'response']), where);
    /** @param {'request'|'response'} side */
    const section = (side) => {
      const at = `${where}.${side}`;
      if (o[side] === undefined || o[side] === null) return { set: [], remove: [], append: [] };
      const s = v.object(o[side], at);
      v.only(s, HeaderRewriter.SECTION_FIELDS[side], at);
      const name = (/** @type {unknown} */ n, /** @type {string} */ w) => HeaderRewriter.#name(v.string(n, w, 1, 100).toLowerCase(), w, side, route);
      /** @param {'set'|'append'} k @returns {[string, string][]} */
      const pairs = (k) => {
        if (s[k] === undefined || s[k] === null) return [];
        const m = v.object(s[k], `${at}.${k}`);
        return Object.entries(m).map(([n, val]) => [name(n, `${at}.${k}.${n}`), HeaderRewriter.#value(v.string(val, `${at}.${k}.${n}`, 0, 1000), `${at}.${k}.${n}`, route)]);
      };
      const remove = s.remove === undefined || s.remove === null ? [] : v.array(s.remove, `${at}.remove`).map((n, i) => name(n, `${at}.remove[${i}]`));
      const out = { set: pairs('set'), remove, append: side === 'request' ? pairs('append') : [] };
      if (out.set.length + out.remove.length + out.append.length > HeaderRewriter.MAX_RULES) throw new ConfigError(`${at} has more than ${HeaderRewriter.MAX_RULES} rules`);
      return out;
    };
    const request = section('request');
    const { set, remove } = section('response');
    return { request, response: { set, remove } };
  }

  /**
   * @param {string} n
   * @param {string} where
   * @param {'request'|'response'} side
   * @param {{ auth: string, injectsKey: boolean }} route
   */
  static #name(n, where, side, route) {
    if (!HeaderRewriter.NAME.test(n)) throw new ConfigError(`${where} is not a valid header name`);
    if (HeaderRewriter.FRAMING.has(n)) throw new ConfigError(`${where}: "${n}" controls message framing and cannot be rewritten`);
    if (side === 'request') {
      if (HeaderRewriter.GATEWAY_OWNED.has(n) || n.startsWith('x-user-') || n.startsWith('x-geo-')) throw new ConfigError(`${where}: "${n}" is set by the gateway and cannot be rewritten`);
      if (n === 'authorization' && (route.injectsKey || route.auth === 'user')) throw new ConfigError(`${where}: authorization is owned by injectApiKey / auth on this route`);
    }
    return n;
  }

  /**
   * @param {string} value
   * @param {string} where
   * @param {{ auth: string }} route
   */
  static #value(value, where, route) {
    if (/[\r\n\0]/.test(value)) throw new ConfigError(`${where} must not contain line breaks`);
    for (const m of value.matchAll(/\$\{([^}]*)\}/g)) {
      if (!HeaderRewriter.VARS.has(m[1])) throw new ConfigError(`${where}: unknown placeholder \${${m[1]}} (known: ${[...HeaderRewriter.VARS].join(', ')})`);
      if (m[1] === 'jwt.sub' && route.auth !== 'user') throw new ConfigError(`${where}: \${jwt.sub} needs auth "user" on the route`);
    }
    return value;
  }

  /**
   * @param {string} template
   * @param {HeaderVars} vars
   */
  static render(template, vars) {
    // Control characters are dropped so a placeholder value can never split a header.
    return template.replace(/\$\{([^}]*)\}/g, (_m, k) => String(vars[/** @type {keyof HeaderVars} */ (k)] ?? '')).replace(/[\x00-\x1f\x7f]/g, '');
  }

  /**
   * Applies request rules to the outgoing header set in place: remove, then set, then append.
   * @param {HeaderRules['request']} rules
   * @param {Record<string, string|string[]>} out
   * @param {HeaderVars} vars
   */
  static applyRequest(rules, out, vars) {
    for (const n of rules.remove) delete out[n];
    for (const [n, t] of rules.set) out[n] = HeaderRewriter.render(t, vars);
    for (const [n, t] of rules.append) {
      const value = HeaderRewriter.render(t, vars);
      const prev = out[n];
      out[n] = prev === undefined ? value : Array.isArray(prev) ? [...prev, value] : `${prev}, ${value}`;
    }
  }

  /**
   * Applies response rules to the relayed header set in place: remove, then set.
   * @param {HeaderRules['response']} rules
   * @param {Record<string, string|string[]>} out
   * @param {HeaderVars} vars
   */
  static applyResponse(rules, out, vars) {
    for (const n of rules.remove) delete out[n];
    for (const [n, t] of rules.set) out[n] = HeaderRewriter.render(t, vars);
  }
}
