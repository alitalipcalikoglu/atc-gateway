import { readFileSync } from 'node:fs';
import { ConfigError, EnvReader } from './config.js';
import { HeaderRewriter } from './header-rewriter.js';

/** @typedef {import('./types.js').Route} Route */
/** @typedef {import('./types.js').RoutesDocument} RoutesDocument */

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

/**
 * Loads and validates routes.json, resolves `injectApiKey` secrets from the environment and
 * answers "which route handles this request". An exact route beats every prefix route, then the
 * longest path prefix wins (a trailing slash does not count); a host-specific route beats a
 * host-agnostic one with the same path.
 */
export class RouteTable {
  /** Every key a route object may carry; anything else is a typo and refused at parse time. */
  static FIELDS = new Set(['id', 'host', 'pathPrefix', 'exact', 'stripPrefix', 'upstreams', 'methods', 'auth', 'injectApiKey', 'cors', 'rateLimit', 'bodyLimit', 'timeoutMs', 'healthPath', 'policy', 'geo', 'failFast', 'headers', 'retry', 'websocket', 'maxConcurrent']);
  /** Keys of the other objects in routes.json; unknown ones are refused like unknown route fields. */
  static ROOT_FIELDS = new Set(['routes', 'jwt']);
  static JWT_FIELDS = new Set(['jwksUrl', 'issuer', 'audience']);
  static POLICY_FIELDS = new Set(['name', 'subject', 'cost', 'failOpen']);
  static RETRY_FIELDS = new Set(['attempts', 'on', 'budgetPercent']);
  static UPSTREAM_FIELDS = new Set(['url', 'tls']);
  static TLS_FIELDS = new Set(['ca', 'cert', 'key', 'servername', 'rejectUnauthorized']);
  /** The gateway's own endpoints; they are answered before any route. */
  static RESERVED = new Set(['/health', '/ready', '/metrics', '/openapi.yaml', '/v1/info']);
  /**
   * `/` alone, or segments of unreserved characters (RFC 3986) with an optional trailing slash. A
   * character outside this set has several spellings (`:` and `%3A`), and a request using another one
   * than the route would miss it and fall through to a broader route.
   */
  static PATH = /^(\/|(\/[A-Za-z0-9._~-]+)+\/?)$/;
  static RETRY_ON = new Set([502, 503, 504, 'connect']);
  static MAX_RETRY_ATTEMPTS = 3;
  /** Pause before a retry. The proxy sends a retry at once (to the next upstream), so it is 0; it stays in the budget formula. */
  static RETRY_BACKOFF_MS = 0;

  /**
   * @param {Route[]} routes
   * @param {import('./types.js').JwtSettings|null} jwt
   */
  constructor(routes, jwt) {
    // An exact route goes first whatever its length: the prefix "/a/" is longer than the exact "/a" and matches it too.
    this.routes = [...routes].sort((a, b) => Number(b.exact) - Number(a.exact) || RouteTable.#bare(b.pathPrefix).length - RouteTable.#bare(a.pathPrefix).length || Number(b.host !== null) - Number(a.host !== null));
    this.jwt = jwt;
    if (this.routes.some((r) => r.auth === 'user') && !jwt) throw new ConfigError('routes with auth "user" need a top-level "jwt" section');
  }

  /**
   * The longest one exchange on a route can keep the process busy: every attempt may wait its own
   * first-byte timeout plus the retry backoff, then the body may keep the exchange open until it is
   * silent for `BODY_IDLE_TIMEOUT_MS`. Attempts are `1 + retry.attempts` with a retry policy;
   * without one a safe method moves on to every other upstream (the built-in retry), so one per
   * upstream.
   * @param {Route} route
   * @param {{ defaultTimeoutMs: number, bodyIdleTimeoutMs: number }} o
   */
  static budgetMs(route, { defaultTimeoutMs, bodyIdleTimeoutMs }) {
    const attempts = route.retry ? 1 + route.retry.attempts : route.upstreams.length;
    return attempts * ((route.timeoutMs ?? defaultTimeoutMs) + RouteTable.RETRY_BACKOFF_MS) + bodyIdleTimeoutMs;
  }

  /**
   * Refuse a table with a route whose {@link RouteTable.budgetMs} exceeds the process request
   * budget (`REQUEST_BUDGET_MS`): a shutdown would cut such an exchange at the force-exit timer.
   * @param {{ defaultTimeoutMs: number, bodyIdleTimeoutMs: number, requestBudgetMs: number }} o
   */
  assertBudget({ defaultTimeoutMs, bodyIdleTimeoutMs, requestBudgetMs }) {
    for (const route of this.routes) {
      const budget = RouteTable.budgetMs(route, { defaultTimeoutMs, bodyIdleTimeoutMs });
      if (budget > requestBudgetMs) {
        const attempts = route.retry ? 1 + route.retry.attempts : route.upstreams.length;
        throw new ConfigError(`route "${route.id}" may take ${budget} ms (${attempts} attempt(s) × ${route.timeoutMs ?? defaultTimeoutMs} ms timeout + ${bodyIdleTimeoutMs} ms BODY_IDLE_TIMEOUT_MS), above REQUEST_BUDGET_MS ${requestBudgetMs}: lower its timeoutMs or retry.attempts, or raise REQUEST_BUDGET_MS and PM2 kill_timeout`);
      }
    }
  }

  /**
   * @param {string} path
   * @param {NodeJS.ProcessEnv} [env]
   */
  static load(path, env = process.env) {
    let raw;
    try {
      raw = readFileSync(path, 'utf8');
    } catch (err) {
      throw new ConfigError(`cannot read routes file ${path}: ${err instanceof Error ? err.message : String(err)}`);
    }
    let doc;
    try {
      doc = JSON.parse(raw);
    } catch (err) {
      throw new ConfigError(`routes file is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    return RouteTable.parse(doc, env);
  }

  /**
   * @param {unknown} doc
   * @param {NodeJS.ProcessEnv} env
   */
  static parse(doc, env) {
    // Upstreams and the JWKS URL are outbound URLs: https only, http with ALLOW_INSECURE_URLS=true (a local install).
    const v = new Validator({ allowInsecure: new EnvReader(env).boolean('ALLOW_INSECURE_URLS', false) });
    const root = v.object(doc, 'routes file');
    v.only(root, RouteTable.ROOT_FIELDS, 'routes file');
    const list = v.array(root.routes, 'routes');
    if (list.length === 0) throw new ConfigError('routes must contain at least one route');
    const routes = list.map((item, i) => RouteTable.#route(v, item, `routes[${i}]`, env));
    if (new Set(routes.map((r) => r.id)).size !== routes.length) throw new ConfigError('route ids must be unique');
    // "/a" and "/a/" are the same prefix but two different exact paths; an exact route may sit on a prefix route's path.
    const keys = routes.map((r) => `${r.host ?? '*'}${r.exact ? `=${r.pathPrefix}` : `${RouteTable.#bare(r.pathPrefix)}/`}`);
    if (new Set(keys).size !== keys.length) throw new ConfigError('two routes share the same host and pathPrefix');
    let jwt = null;
    if (root.jwt !== undefined && root.jwt !== null) {
      const j = v.object(root.jwt, 'jwt');
      v.only(j, RouteTable.JWT_FIELDS, 'jwt');
      jwt = {
        jwksUrl: v.url(j.jwksUrl, 'jwt.jwksUrl'),
        issuer: v.string(j.issuer, 'jwt.issuer', 1, 500),
        audience: v.string(j.audience, 'jwt.audience', 1, 200),
      };
    }
    return new RouteTable(routes, jwt);
  }

  /**
   * @param {Validator} v
   * @param {unknown} item
   * @param {string} where
   * @param {NodeJS.ProcessEnv} env
   * @returns {Route}
   */
  static #route(v, item, where, env) {
    const o = v.object(item, where);
    for (const k of Object.keys(o)) if (!RouteTable.FIELDS.has(k)) throw new ConfigError(`${where}.${k} is not a route field (typo? known: ${[...RouteTable.FIELDS].join(', ')})`);
    const id = v.string(o.id, `${where}.id`, 1, 60);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new ConfigError(`${where}.id must be lower-case letters, digits and dashes`);
    const pathPrefix = v.string(o.pathPrefix, `${where}.pathPrefix`, 1, 500);
    if (!RouteTable.PATH.test(pathPrefix) || RouteTable.pathProblem(pathPrefix)) throw new ConfigError(`${where}.pathPrefix must be an absolute path of letters, digits, "-", ".", "_", "~" and single slashes, without dot segments`);
    const exact = o.exact === undefined || o.exact === null ? false : v.boolean(o.exact, `${where}.exact`);
    if (exact && RouteTable.RESERVED.has(pathPrefix)) throw new ConfigError(`${where}.exact on ${pathPrefix} can never match: the gateway answers that path itself`);
    let stripPrefix = o.stripPrefix === undefined || o.stripPrefix === null ? null : v.string(o.stripPrefix, `${where}.stripPrefix`, 1, 500);
    if (stripPrefix !== null) {
      stripPrefix = stripPrefix.replace(/\/+$/, '');
      // A segment boundary, not a string prefix: "/api/med" stripped from "/api/media/x" would leave "/ia/x".
      if (stripPrefix !== '' && pathPrefix !== stripPrefix && !pathPrefix.startsWith(`${stripPrefix}/`)) throw new ConfigError(`${where}.stripPrefix must be a prefix of pathPrefix ending at a / boundary`);
      if (stripPrefix === '') stripPrefix = null;
    }
    /** @type {Record<string, import('./types.js').UpstreamTls>} */
    const tls = {};
    const upstreams = v.array(o.upstreams, `${where}.upstreams`).map((u, i) => RouteTable.#upstream(v, u, `${where}.upstreams[${i}]`, tls));
    if (upstreams.length === 0) throw new ConfigError(`${where}.upstreams must contain at least one origin`);
    if (new Set(upstreams).size !== upstreams.length) throw new ConfigError(`${where}.upstreams lists the same origin twice`);
    let methods = null;
    if (o.methods !== undefined && o.methods !== null) {
      methods = v.array(o.methods, `${where}.methods`).map((m, i) => v.string(m, `${where}.methods[${i}]`, 3, 7).toUpperCase());
      for (const m of methods) if (!METHODS.has(m)) throw new ConfigError(`${where}.methods contains unsupported method "${m}"`);
    }
    const auth = o.auth === undefined ? 'none' : v.string(o.auth, `${where}.auth`, 4, 4);
    if (auth !== 'none' && auth !== 'user') throw new ConfigError(`${where}.auth must be "none" or "user"`);
    let injectApiKey = null;
    if (o.injectApiKey !== undefined && o.injectApiKey !== null) {
      const envName = v.string(o.injectApiKey, `${where}.injectApiKey`, 1, 100);
      if (!/^[A-Z][A-Z0-9_]*$/.test(envName)) throw new ConfigError(`${where}.injectApiKey must name an environment variable (UPPER_SNAKE_CASE)`);
      const secret = env[envName]?.trim();
      if (!secret) throw new ConfigError(`${where}.injectApiKey refers to ${envName}, which is not set`);
      if (secret.length < 32) throw new ConfigError(`${envName} must be at least 32 characters`);
      injectApiKey = secret;
    }
    let cors = null;
    if (o.cors !== undefined && o.cors !== null) {
      cors = v.array(o.cors, `${where}.cors`).map((c, i) => v.string(c, `${where}.cors[${i}]`, 1, 300).toLowerCase());
      for (const c of cors) if (c !== '*' && !/^https?:\/\/[^\s/]+$/.test(c)) throw new ConfigError(`${where}.cors entry "${c}" must be an origin or *`);
    }
    const websocket = o.websocket === undefined || o.websocket === null ? false : v.boolean(o.websocket, `${where}.websocket`);
    if (websocket && methods && !methods.includes('GET')) throw new ConfigError(`${where}.websocket needs GET in methods (the handshake is a GET)`);
    return {
      id,
      host: o.host === undefined || o.host === null ? null : v.string(o.host, `${where}.host`, 1, 253).toLowerCase().replace(/\.$/, ''),
      pathPrefix,
      exact,
      stripPrefix,
      upstreams,
      tls,
      methods,
      auth: /** @type {'none'|'user'} */ (auth),
      injectApiKey,
      cors,
      rateLimit: o.rateLimit === undefined || o.rateLimit === null ? null : v.integer(o.rateLimit, `${where}.rateLimit`, 1),
      bodyLimit: o.bodyLimit === undefined || o.bodyLimit === null ? null : v.integer(o.bodyLimit, `${where}.bodyLimit`, 0),
      timeoutMs: o.timeoutMs === undefined || o.timeoutMs === null ? null : v.integer(o.timeoutMs, `${where}.timeoutMs`, 100),
      healthPath: o.healthPath === undefined || o.healthPath === null ? '/health' : v.string(o.healthPath, `${where}.healthPath`, 1, 200),
      policy: RouteTable.#policy(v, o.policy, `${where}.policy`, auth),
      geo: o.geo === undefined || o.geo === null ? false : v.boolean(o.geo, `${where}.geo`),
      failFast: o.failFast === undefined || o.failFast === null ? false : v.boolean(o.failFast, `${where}.failFast`),
      headers: o.headers === undefined || o.headers === null ? null : HeaderRewriter.parse(v, o.headers, `${where}.headers`, { auth, injectsKey: injectApiKey !== null }),
      retry: RouteTable.#retry(v, o.retry, `${where}.retry`),
      websocket,
      maxConcurrent: o.maxConcurrent === undefined || o.maxConcurrent === null ? null : v.integer(o.maxConcurrent, `${where}.maxConcurrent`, 1),
    };
  }

  /**
   * `{ attempts, on, budgetPercent }`: retries for idempotent requests only (GET/HEAD/OPTIONS, or any
   * method carrying `Idempotency-Key`), at most three, on the listed upstream answers or connect
   * failures, and only while the route's retry budget for the current minute lasts.
   * @param {Validator} v
   * @param {unknown} raw
   * @param {string} where
   * @returns {import('./types.js').RetryPolicy|null}
   */
  static #retry(v, raw, where) {
    if (raw === undefined || raw === null) return null;
    const o = v.object(raw, where);
    v.only(o, RouteTable.RETRY_FIELDS, where);
    const attempts = v.integer(o.attempts, `${where}.attempts`, 1);
    if (attempts > RouteTable.MAX_RETRY_ATTEMPTS) throw new ConfigError(`${where}.attempts must be <= ${RouteTable.MAX_RETRY_ATTEMPTS}`);
    const list = o.on === undefined ? [502, 503, 504, 'connect'] : v.array(o.on, `${where}.on`);
    if (list.length === 0) throw new ConfigError(`${where}.on must name at least one trigger`);
    /** @type {Set<number|'connect'>} */
    const on = new Set();
    for (const t of list) {
      if (!RouteTable.RETRY_ON.has(/** @type {any} */ (t))) throw new ConfigError(`${where}.on accepts 502, 503, 504 and "connect", got ${JSON.stringify(t)}`);
      on.add(/** @type {number|'connect'} */ (t));
    }
    const budgetPercent = o.budgetPercent === undefined ? 20 : v.integer(o.budgetPercent, `${where}.budgetPercent`, 1);
    if (budgetPercent > 100) throw new ConfigError(`${where}.budgetPercent must be <= 100`);
    return { attempts, on, budgetPercent };
  }

  /**
   * An upstream is an origin string, or `{ url, tls: { ca, cert, key, servername, rejectUnauthorized } }`
   * for an https upstream with its own trust store or a client certificate. PEM paths are read here,
   * so a reload (SIGHUP) picks up rotated files and a missing file fails the load, not a request.
   * @param {Validator} v
   * @param {unknown} raw
   * @param {string} where
   * @param {Record<string, import('./types.js').UpstreamTls>} tls  Filled with the origin's options.
   */
  static #upstream(v, raw, where, tls) {
    if (typeof raw === 'string') return RouteTable.#origin(v.url(raw, where), where);
    const o = v.object(raw, where);
    v.only(o, RouteTable.UPSTREAM_FIELDS, where);
    const origin = RouteTable.#origin(v.url(o.url, `${where}.url`), `${where}.url`);
    if (o.tls === undefined || o.tls === null) return origin;
    if (!origin.startsWith('https:')) throw new ConfigError(`${where}.tls needs an https upstream`);
    const t = v.object(o.tls, `${where}.tls`);
    v.only(t, RouteTable.TLS_FIELDS, `${where}.tls`);
    const pem = (/** @type {string} */ k) => {
      if (t[k] === undefined || t[k] === null) return null;
      const path = v.string(t[k], `${where}.tls.${k}`, 1, 1000);
      try { return readFileSync(path, 'utf8'); } catch (err) { throw new ConfigError(`${where}.tls.${k}: cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`); }
    };
    const cert = pem('cert');
    const key = pem('key');
    if ((cert === null) !== (key === null)) throw new ConfigError(`${where}.tls.cert and ${where}.tls.key must be set together`);
    const rejectUnauthorized = t.rejectUnauthorized === undefined || t.rejectUnauthorized === null ? true : v.boolean(t.rejectUnauthorized, `${where}.tls.rejectUnauthorized`);
    if (!rejectUnauthorized && !v.allowInsecure) throw new ConfigError(`${where}.tls.rejectUnauthorized false is only accepted with ALLOW_INSECURE_URLS=true (a local install)`);
    const servername = t.servername === undefined || t.servername === null ? null : v.string(t.servername, `${where}.tls.servername`, 1, 253);
    tls[origin] = { ca: pem('ca'), cert, key, servername, rejectUnauthorized };
    return origin;
  }

  /**
   * @param {Validator} v
   * @param {unknown} raw
   * @param {string} where
   * @param {string} auth
   * @returns {import('./types.js').RoutePolicy|null}
   */
  static #policy(v, raw, where, auth) {
    if (raw === undefined || raw === null) return null;
    const o = v.object(raw, where);
    v.only(o, RouteTable.POLICY_FIELDS, where);
    const name = v.string(o.name, `${where}.name`, 1, 80);
    if (!/^[a-z0-9]+([.\-_][a-z0-9]+)*$/.test(name)) throw new ConfigError(`${where}.name must be a ratelimit policy name (lower-case segments)`);
    const subject = o.subject === undefined ? 'ip' : v.string(o.subject, `${where}.subject`, 2, 4);
    if (subject !== 'ip' && subject !== 'user' && subject !== 'key') throw new ConfigError(`${where}.subject must be "ip", "user" or "key"`);
    // Without verified credentials a "key" would be whatever the client sends: a new value, a new budget.
    if (subject !== 'ip' && auth !== 'user') throw new ConfigError(`${where}.subject "${subject}" needs auth "user" on the route`);
    if (o.failOpen === undefined || o.failOpen === null) throw new ConfigError(`${where}.failOpen is required when policy is set (no default — decide explicitly per route)`);
    return { name, subject: /** @type {'ip'|'user'|'key'} */ (subject), cost: o.cost === undefined || o.cost === null ? 1 : v.integer(o.cost, `${where}.cost`, 1), failOpen: v.boolean(o.failOpen, `${where}.failOpen`) };
  }

  /**
   * @param {string} url
   * @param {string} where
   */
  static #origin(url, where) {
    const u = new URL(url);
    if (u.pathname !== '/' || u.search || u.hash || u.username) throw new ConfigError(`${where} must be a bare origin like http://host:port`);
    return u.origin;
  }

  /**
   * Why a request path (query already removed) is refused before route matching, or null. Whatever
   * passes differs from the path the upstream resolves in letter case or a trailing slash at most,
   * and {@link RouteTable.match} handles those two:
   *
   * - it starts with `/` (no absolute-form target, no `*`) and has no `#`, which routers cut off;
   * - no `;`, plain or encoded: servers with path parameters route `/users;x` as `/users`;
   * - no encoded control character, at which some servers cut the path;
   * - no `.` or `..` segment, no empty segment (`//`), no backslash;
   * - no malformed percent-encoding, and none of a slash, a backslash or a character that needs no
   *   encoding (letters, digits, `-`, `.`, `_`, `~`): `/%75sers` is `/users` to the upstream.
   *
   * @param {string} path
   * @returns {string|null}
   */
  static pathProblem(path) {
    if (!path.startsWith('/')) return 'the request target must be an absolute path';
    if (path.includes('\\') || path.includes('#')) return 'path must not contain backslashes or a fragment';
    if (/;|%3b/i.test(path)) return 'path must not contain ";" (path parameters)';
    if (/%([01][0-9a-f]|7f)/i.test(path)) return 'path must not contain control characters';
    if (path.includes('//')) return 'path must not contain empty segments';
    if (path.split('/').some((s) => s === '.' || s === '..')) return 'path must not contain dot segments';
    if (/%(?![0-9a-f]{2})/i.test(path)) return 'path has malformed percent-encoding';
    if (/%(2[def]|3[0-9]|4[1-9a-f]|5[0-9acf]|6[1-9a-f]|7[0-9ae])/i.test(path)) return 'path must not encode slashes, backslashes, letters, digits, "-", ".", "_" or "~"';
    return null;
  }

  /**
   * The route for a path. A narrower route also decides the spellings of its path that differ in
   * letter case or by a trailing slash, because the upstream may treat them as the same path: they
   * match nothing (404) unless a route at least as narrow is configured for that spelling. Without
   * this they would fall through to a broader route.
   * @param {string} host  Request host header (may carry a port).
   * @param {string} path  Request path without query, already accepted by {@link RouteTable.pathProblem}.
   * @returns {Route|undefined}
   */
  match(host, path) {
    const h = RouteTable.hostOf(host);
    const folded = RouteTable.#fold(path);
    /** @type {Route|undefined} */
    let found;
    let guarded = 0;
    for (const r of this.routes) {
      if (r.host !== null && r.host !== h) continue;
      if (r.exact ? path === r.pathPrefix : RouteTable.#prefixMatches(r.pathPrefix, path)) found ??= r;
      else if (r.exact ? folded === RouteTable.#fold(r.pathPrefix) : RouteTable.#prefixMatches(RouteTable.#fold(r.pathPrefix), folded)) guarded = Math.max(guarded, RouteTable.#bare(r.pathPrefix).length);
    }
    return found && RouteTable.#bare(found.pathPrefix).length >= guarded ? found : undefined;
  }

  /** A path without its trailing slash; "/" is the empty path. @param {string} path */
  static #bare(path) {
    return path.replace(/\/$/, '');
  }

  /** The form two spellings of one path share. @param {string} path */
  static #fold(path) {
    return RouteTable.#bare(path).toLowerCase();
  }

  /**
   * Host header without its port and without the root dot (`x.test.` is `x.test`); an IPv6 literal (`[::1]:3000`) keeps its brackets and colons.
   * @param {string} host
   */
  static hostOf(host) {
    const h = host.trim().toLowerCase();
    if (h.startsWith('[')) { const end = h.indexOf(']'); return end === -1 ? h : h.slice(0, end + 1); }
    return h.split(':')[0].replace(/\.$/, '');
  }

  /**
   * "/api/" matches "/api/x" and "/api" (not "/apix"); "/" matches everything.
   * @param {string} prefix
   * @param {string} path
   */
  static #prefixMatches(prefix, path) {
    const bare = RouteTable.#bare(prefix);
    return path === bare || path.startsWith(`${bare}/`);
  }

  /**
   * Path to send upstream.
   * @param {Route} route
   * @param {string} path
   */
  static rewrite(route, path) {
    if (!route.stripPrefix) return path;
    if (path !== route.stripPrefix && !path.startsWith(`${route.stripPrefix}/`)) return path;
    const rest = path.slice(route.stripPrefix.length);
    return rest.startsWith('/') ? rest : `/${rest}`;
  }
}

/** Tiny structural validator producing ConfigError messages with a location. */
export class Validator {
  /** @param {{ allowInsecure?: boolean }} [opts] */
  constructor({ allowInsecure = false } = {}) {
    this.allowInsecure = allowInsecure;
  }

  /**
   * Refuses keys outside `allowed`: a typo must fail the load, never silently disable a setting.
   * @param {Record<string, unknown>} o
   * @param {Set<string>} allowed
   * @param {string} where
   */
  only(o, allowed, where) {
    for (const k of Object.keys(o)) if (!allowed.has(k)) throw new ConfigError(`${where}.${k} is not a known field (known: ${[...allowed].join(', ')})`);
  }

  /** @param {unknown} v @param {string} where */
  boolean(v, where) {
    if (typeof v !== 'boolean') throw new ConfigError(`${where} must be true or false`);
    return v;
  }

  /**
   * @param {unknown} v
   * @param {string} where
   * @returns {Record<string, any>}
   */
  object(v, where) {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new ConfigError(`${where} must be an object`);
    return /** @type {Record<string, any>} */ (v);
  }

  /**
   * @param {unknown} v
   * @param {string} where
   * @returns {unknown[]}
   */
  array(v, where) {
    if (!Array.isArray(v)) throw new ConfigError(`${where} must be an array`);
    return v;
  }

  /**
   * @param {unknown} v
   * @param {string} where
   * @param {number} min
   * @param {number} max
   */
  string(v, where, min, max) {
    if (typeof v !== 'string' || v.length < min || v.length > max) throw new ConfigError(`${where} must be a string of ${min}..${max} characters`);
    return v;
  }

  /**
   * @param {unknown} v
   * @param {string} where
   * @param {number} min
   */
  integer(v, where, min) {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min) throw new ConfigError(`${where} must be an integer >= ${min}`);
    return v;
  }

  /**
   * @param {unknown} v
   * @param {string} where
   */
  url(v, where) {
    const s = this.string(v, where, 1, 2000);
    let u;
    try {
      u = new URL(s);
    } catch {
      throw new ConfigError(`${where} must be an absolute URL`);
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ConfigError(`${where} must use http or https`);
    if (u.protocol === 'http:' && !this.allowInsecure) throw new ConfigError(`${where} must use https (http only with ALLOW_INSECURE_URLS=true, for a local install)`);
    return s;
  }
}
