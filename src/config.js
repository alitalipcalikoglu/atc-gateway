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
    this.trustProxy = v.trustProxy;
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
      port: r.integer('PORT', 3000, { min: 1, max: 65535 }),
      host: r.optional('HOST') || '0.0.0.0',
      logLevel: Config.#logLevel(r.optional('LOG_LEVEL') || 'info'),
      trustProxy: r.boolean('TRUST_PROXY', false),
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
      serverName,
    });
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
    const url = r.optional(`${prefix}_URL`).replace(/\/+$/, '');
    const apiKey = r.optional(`${prefix}_API_KEY`);
    if (!url && !apiKey) return null;
    if (!url || !apiKey) throw new ConfigError(`${prefix}_URL and ${prefix}_API_KEY must be set together`);
    if (!/^https?:\/\/[^\s]+$/.test(url)) throw new ConfigError(`${prefix}_URL must be an absolute http(s) URL`);
    if (apiKey.length < 32) throw new ConfigError(`${prefix}_API_KEY must be at least 32 characters`);
    return { url, apiKey, ...extra };
  }
}

/** Typed accessors over a raw environment map. */
class EnvReader {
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
