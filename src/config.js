import { ProxyChain, ProxyListError } from './proxy-chain.js';

export class ConfigError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** Validated process configuration (routes live in a separate file, see RouteTable). */
export class Config {
  /** @param {import('./types.js').ConfigValues} v */
  constructor(v) {
    this.port = v.port;
    this.host = v.host;
    this.logLevel = v.logLevel;
    this.trustedProxies = v.trustedProxies;
    this.tls = v.tls;
    this.routesFile = v.routesFile;
    this.rateLimitMax = v.rateLimitMax;
    this.bodyLimit = v.bodyLimit;
    this.upstreamTimeoutMs = v.upstreamTimeoutMs;
    this.upstreamConnectTimeoutMs = v.upstreamConnectTimeoutMs;
    this.upstreamCooldownMs = v.upstreamCooldownMs;
    this.upstreamBreakerThreshold = v.upstreamBreakerThreshold;
    this.upstreamHealthIntervalMs = v.upstreamHealthIntervalMs;
    this.metricsToken = v.metricsToken;
    this.hstsMaxAge = v.hstsMaxAge;
    this.serverName = v.serverName;
    this.ratelimit = v.ratelimit;
    this.geo = v.geo;
    this.audit = v.audit;
    this.auditDrainMs = v.auditDrainMs;
    this.bodyIdleTimeoutMs = v.bodyIdleTimeoutMs;
    this.clientIdleTimeoutMs = v.clientIdleTimeoutMs;
    this.requestBudgetMs = v.requestBudgetMs;
    this.dataDir = v.dataDir;
    Object.freeze(this);
  }

  /**
   * @param {NodeJS.ProcessEnv} [env]
   * @returns {Config}
   */
  /** @param {string} level */
  static #logLevel(level) {
    if (!Config.LOG_LEVELS.has(level)) throw new ConfigError(`LOG_LEVEL must be one of ${[...Config.LOG_LEVELS].join(', ')}`);
    return level;
  }

  static LOG_LEVELS = new Set(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);
  /** Room for the close calls (server, upstream agents) after the longest proxied request and the audit drain. */
  static SHUTDOWN_MARGIN_MS = 5_000;

  /**
   * Force-exit budget of a graceful shutdown: the longest a proxied exchange may run
   * (`REQUEST_BUDGET_MS`; every route's attempts × (timeout + backoff) + `BODY_IDLE_TIMEOUT_MS` must
   * fit, checked on every routes load), plus the audit drain budget, plus a margin for the close
   * calls. PM2's `kill_timeout` in `ecosystem.config.cjs` must exceed it.
   */
  get forceExitMs() { return this.requestBudgetMs + this.auditDrainMs + Config.SHUTDOWN_MARGIN_MS; }

  static fromEnv(env = process.env) {
    const r = new EnvReader(env);
    const certPath = r.optional('TLS_CERT_PATH');
    const keyPath = r.optional('TLS_KEY_PATH');
    if (Boolean(certPath) !== Boolean(keyPath)) throw new ConfigError('TLS_CERT_PATH and TLS_KEY_PATH must be set together');
    const metricsToken = r.optional('METRICS_TOKEN') || null;
    if (metricsToken && metricsToken.length < 32) throw new ConfigError('METRICS_TOKEN must be at least 32 characters');
    const serverName = r.optional('SERVER_NAME') || 'atc-gateway';
    if (!/^[A-Za-z0-9._-]{1,40}$/.test(serverName)) throw new ConfigError('SERVER_NAME must match [A-Za-z0-9._-]{1,40}');
    return new Config({
      port: r.port('PORT', 3000),
      host: r.optional('HOST') || '0.0.0.0',
      logLevel: Config.#logLevel(r.optional('LOG_LEVEL') || 'info'),
      trustedProxies: Config.#trustedProxies(r),
      tls: certPath ? { certPath, keyPath } : null,
      routesFile: r.optional('ROUTES_FILE') || './routes.json',
      rateLimitMax: r.integer('RATE_LIMIT_MAX', 300, { min: 1 }),
      bodyLimit: r.integer('BODY_LIMIT', 1_048_576, { min: 1_024 }),
      upstreamTimeoutMs: r.integer('UPSTREAM_TIMEOUT_MS', 30_000, { min: 1_000 }),
      upstreamConnectTimeoutMs: r.integer('UPSTREAM_CONNECT_TIMEOUT_MS', 5_000, { min: 100 }),
      upstreamCooldownMs: r.integer('UPSTREAM_COOLDOWN_MS', 10_000, { min: 0 }),
      // Stage 9: consecutive failures (closed state) before the breaker opens. Default 1 keeps the
      // pre-Stage-9 behavior (any single failure opens it) unless an operator opts into tolerance.
      upstreamBreakerThreshold: r.integer('UPSTREAM_BREAKER_THRESHOLD', 1, { min: 1 }),
      // Active health checks: every upstream's route healthPath is polled so a dead one is skipped before
      // a client request hits it, and a recovered one rejoins without waiting for traffic. 0 turns them off.
      upstreamHealthIntervalMs: r.integer('UPSTREAM_HEALTH_INTERVAL_MS', 5_000, { min: 0 }),
      metricsToken,
      hstsMaxAge: r.integer('HSTS_MAX_AGE', certPath ? 31_536_000 : 0, { min: 0 }),
      ratelimit: Config.#service(r, 'RATELIMIT', { timeoutMs: r.integer('RATELIMIT_TIMEOUT_MS', 300, { min: 50 }) }),
      geo: Config.#service(r, 'GEO', { timeoutMs: r.integer('GEO_TIMEOUT_MS', 300, { min: 50 }), cacheSec: r.integer('GEO_CACHE_SEC', 600, { min: 1 }) }),
      audit: Config.#service(r, 'AUDIT', { sampleSec: r.integer('AUDIT_SAMPLE_SEC', 10, { min: 0, max: 3_600 }) }),
      auditDrainMs: r.integer('AUDIT_DRAIN_MS', 5_000, { min: 0, max: 60_000 }),
      // A request body (client) or response body (upstream) that sends no byte for this long is cut:
      // 408 REQUEST_BODY_TIMEOUT before the upstream answered, UPSTREAM_IDLE once it did.
      bodyIdleTimeoutMs: r.integer('BODY_IDLE_TIMEOUT_MS', 30_000, { min: 100, max: 600_000 }),
      clientIdleTimeoutMs: r.integer('CLIENT_IDLE_TIMEOUT_MS', 120_000, { min: 100, max: 3_600_000 }),
      // The longest one proxied exchange may run, retries included; routes that could exceed it are refused.
      // The default fits a 120 s upload route with one upstream and the default body idle limit.
      requestBudgetMs: r.integer('REQUEST_BUDGET_MS', 150_000, { min: 1_000, max: 900_000 }),
      // Where runtime state is kept (breakers.json). Created at startup when missing.
      dataDir: r.optional('DATA_DIR') || './data',
      serverName,
    });
  }

  /**
   * `TRUSTED_PROXIES`: the reverse proxies in front of the gateway whose forwarding headers count (see
   * {@link ProxyChain}), the same variable, meaning and errors as in every other service (core's
   * `parseTrustedProxies`).
   * @param {EnvReader} r
   */
  static #trustedProxies(r) {
    for (const old of ['TRUST_PROXY', 'TRUST_PROXY_HOPS']) {
      if (r.optional(old) !== '') throw new ConfigError(`${old} is no longer supported: remove it and set TRUSTED_PROXIES to the addresses or CIDR ranges of the reverse proxies in front of this service (empty = none)`);
    }
    try {
      return new ProxyChain(r.optional('TRUSTED_PROXIES').split(',').map((s) => s.trim()).filter(Boolean)).trustedProxies;
    } catch (err) {
      if (err instanceof ProxyListError) throw new ConfigError(`TRUSTED_PROXIES: ${err.message}`);
      throw err;
    }
  }

  /**
   * `<PREFIX>_URL` + `<PREFIX>_API_KEY`: both or neither. Empty = the integration is off.
   * @template T
   * @param {EnvReader} r
   * @param {string} prefix
   * @param {T} extra
   * @returns {({ url: string, apiKey: string } & T)|null}
   */
  static #service(r, prefix, extra) {
    const url = r.url(`${prefix}_URL`); // https only, http with ALLOW_INSECURE_URLS=true (a local install)
    const apiKey = r.optional(`${prefix}_API_KEY`);
    if (!url && !apiKey) return null;
    if (!url || !apiKey) throw new ConfigError(`${prefix}_URL and ${prefix}_API_KEY must be set together`);
    if (apiKey.length < 32) throw new ConfigError(`${prefix}_API_KEY must be at least 32 characters`);
    return { url, apiKey, ...extra };
  }
}

/** Typed accessors over a raw environment map. */
/**
 * Environment reader. The gateway deliberately has no service-core dependency (see gateway-api.js), so
 * this mirrors core's `EnvReader` surface where the gateway needs it: `port()` and `url()` apply the
 * same platform rules with the same messages.
 */
export class EnvReader {
  /** @param {NodeJS.ProcessEnv} env */
  constructor(env) {
    this.env = env;
  }

  /** @param {string} name */
  optional(name) {
    return this.env[name]?.trim() ?? '';
  }

  /**
   * @param {string} name
   * @param {number} fallback
   * @param {{ min?: number, max?: number }} [range]
   */
  integer(name, fallback, range = {}) {
    const raw = this.optional(name);
    if (raw === '') return fallback;
    if (!/^-?\d+$/.test(raw)) throw new ConfigError(`${name} must be an integer, got "${raw}"`);
    const n = Number(raw);
    if (range.min !== undefined && n < range.min) throw new ConfigError(`${name} must be >= ${range.min}`);
    if (range.max !== undefined && n > range.max) throw new ConfigError(`${name} must be <= ${range.max}`);
    return n;
  }

  /**
   * A TCP port, 1..65535. `0` (an ephemeral port) is accepted only with `ALLOW_EPHEMERAL_PORT=true`,
   * which test helpers set; a production configuration cannot bind an unpredictable port by mistake.
   * @param {string} name
   * @param {number} fallback
   */
  port(name, fallback) {
    const n = this.integer(name, fallback, { min: 0, max: 65_535 });
    if (n === 0 && !this.boolean('ALLOW_EPHEMERAL_PORT', false)) throw new ConfigError(`${name} must be 1..65535 (0 only with ALLOW_EPHEMERAL_PORT=true, for tests)`);
    return n;
  }

  /**
   * An outbound base URL: `https:` only, since traffic between hosts must be encrypted; `http:` is
   * accepted when `ALLOW_INSECURE_URLS=true`, the exception a local install sets. Returned trimmed,
   * without a trailing slash; unset returns `''`.
   * @param {string} name
   */
  url(name) {
    const raw = this.optional(name);
    if (raw === '') return '';
    /** @type {URL} */
    let u;
    try { u = new URL(raw); } catch { throw new ConfigError(`${name} must be an absolute URL, got "${raw}"`); }
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && this.boolean('ALLOW_INSECURE_URLS', false))) {
      throw new ConfigError(`${name} must use https (http only with ALLOW_INSECURE_URLS=true, for a local install), got "${raw}"`);
    }
    if (u.username || u.password) throw new ConfigError(`${name} must not carry credentials`);
    return raw.replace(/\/+$/, '');
  }

  /**
   * @param {string} name
   * @param {boolean} fallback
   */
  boolean(name, fallback) {
    const raw = this.optional(name);
    if (raw === '') return fallback;
    if (raw === 'true' || raw === '1') return true;
    if (raw === 'false' || raw === '0') return false;
    throw new ConfigError(`${name} must be true or false, got "${raw}"`);
  }
}
