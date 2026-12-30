/**
 * What a log line may say about a request or an error. URLs, error texts and error properties carry
 * other people's data (addresses, search terms) and credentials (link tokens, signatures, keys), so a
 * line is built from what is known to be harmless instead of masking what is known to be sensitive: a
 * new route in routes.json or a new error needs no entry anywhere to be safe.
 *
 * - The path of the access log is the route's configured `pathPrefix`; of the rest only the platform's
 *   generated ids stay, everything else is `…`. The gateway does not know what its upstreams keep in
 *   their paths; the upstream's own log names the route pattern under the same request id.
 * - An error, under any key and at any depth: type, message, stack, cause, aggregated errors and a
 *   fixed list of technical properties. The message and every text of an error go through
 *   {@link LogFields.text}.
 *
 * The error and text rules are a copy of `LogFields` in atc-service-core, on which the gateway does not
 * depend; a change there belongs here too.
 */
export class LogFields {
  /** Logged instead of a path no route matched. */
  static NO_ROUTE = '(no route)';
  /** A generated id of the platform (`Ids` in atc-service-core), not a secret and needed to follow a case. */
  static ID = /^[a-z]{2,4}_[0-9a-z]{6,12}[0-9a-f]{16}$/;
  /** Longest text kept; a stack is longer than any message worth reading. */
  static MAX_TEXT = 8_192;
  /** Longest text looked at. */
  static MAX_INPUT = 65_536;
  /** Levels followed: causes of causes, fields in fields. What lies deeper is cut. */
  static MAX_DEPTH = 5;
  /** Errors kept of an `AggregateError`. */
  static MAX_ERRORS = 10;
  /** Error properties that describe the failure and never its data. */
  static ERROR_FIELDS = Object.freeze(['code', 'statusCode', 'status', 'httpStatus', 'retryable', 'syscall', 'address', 'port', 'errcode', 'errstr']);
  /** How V8 ends the message of a failed `JSON.parse`; before it stands a piece of the input, in several forms. */
  static #JSON_ERROR = ' is not valid JSON';
  static #HOST = /^(?:\[[0-9a-f:.]{2,45}\]|[a-z0-9_-]{1,63}(?:\.[a-z0-9_-]{1,63}){0,20}\.?)(?::\d{1,5})?$/i;
  /** What this class produced: cleaning it again (the hook, then a serializer) changes nothing. @type {WeakSet<object>} */
  static #clean = new WeakSet();

  /** Serializers by log key, for what pino writes without its hook: the bindings of a child logger. */
  static serializers = Object.freeze({
    /** @param {any} v */ req: (v) => LogFields.request(v),
    /** @param {any} v */ res: (v) => LogFields.response(v),
    /** @param {unknown} v */ err: (v) => LogFields.error(v),
    /** @param {unknown} v */ error: (v) => LogFields.error(v),
  });

  /** @template {object} T @param {T} out @returns {T} */
  static #mark(out) {
    LogFields.#clean.add(out);
    return out;
  }

  /** @param {any} request A Fastify request. */
  static request(request) {
    if (request === null || typeof request !== 'object' || LogFields.#clean.has(request)) return request;
    return LogFields.#mark({ method: request.method, host: request.host, remoteAddress: request.ip, remotePort: request.socket?.remotePort });
  }

  /** @param {any} reply A Fastify reply. */
  static response(reply) {
    return LogFields.#mark({ statusCode: reply?.statusCode });
  }

  /**
   * A request path as the access log shows it.
   * @param {{ pathPrefix: string }|undefined} route @param {string} path
   */
  static path(route, path) {
    if (!route) return LogFields.NO_ROUTE;
    const rest = path.slice(route.pathPrefix.length).split('/').filter((s) => s !== '');
    const shown = rest.map((s) => (LogFields.ID.test(s) ? s : '…')).filter((s, i, all) => s !== '…' || all[i - 1] !== '…');
    return shown.length ? `${route.pathPrefix.replace(/\/$/, '')}/${shown.join('/')}` : route.pathPrefix;
  }

  /**
   * What stands under `err` or `error`: an error, or its text.
   * @param {unknown} err
   * @param {number} [depth]
   * @returns {unknown}
   */
  static error(err, depth = 0) {
    if (err === null || err === undefined || typeof err === 'number' || typeof err === 'boolean') return err;
    if (typeof err !== 'object') return LogFields.text(String(err));
    if (LogFields.#clean.has(err)) return err;
    const e = /** @type {Record<string, unknown>} */ (err);
    /** @type {Record<string, unknown>} */
    const out = { type: err.constructor?.name ?? 'Object' };
    if (typeof e.message === 'string') out.message = LogFields.text(e.message);
    if (typeof e.stack === 'string') out.stack = LogFields.text(e.stack);
    for (const field of LogFields.ERROR_FIELDS) {
      const value = e[field];
      if (typeof value === 'string') out[field] = LogFields.text(value);
      else if (typeof value === 'number' || typeof value === 'boolean') out[field] = value;
    }
    if (depth < LogFields.MAX_DEPTH) {
      if (e.cause !== undefined) out.cause = LogFields.error(e.cause, depth + 1);
      if (Array.isArray(e.errors) && err instanceof AggregateError) out.errors = e.errors.slice(0, LogFields.MAX_ERRORS).map((one) => LogFields.error(one, depth + 1));
    }
    return LogFields.#mark(out);
  }

  /**
   * A free text without the parts that carry data: URLs keep scheme and host; query strings, request
   * paths (as Fastify writes them: in quotation marks, or after the method and a colon), e-mail
   * addresses, bearer tokens and the input a JSON parser quotes are cut out. The text is cut to length
   * last, so that no piece is left that a rule would have recognised whole. Linear in the input.
   * @param {string} text
   */
  static text(text) {
    let s = LogFields.#withoutJsonInput(text);
    if (s.length > LogFields.MAX_INPUT) s = LogFields.#cut(s, LogFields.MAX_INPUT);
    return s
      .replace(/"\/[^\s"]*"/g, '"/…"') // first, while a query string in the path still has its closing mark
      .replace(/\S+/g, (token) => LogFields.#token(token))
      .replace(/\b([A-Z]{3,7}):\/[^\s"]*/g, '$1:/…')
      .replace(/\bbearer\s+[^\s"',]+/gi, 'Bearer …')
      .replace(/[^\s"'<>,;:()/]+/g, (part) => (part.lastIndexOf('@') > 0 || /.%40/i.test(part) ? '…' : part))
      .slice(0, LogFields.MAX_TEXT);
  }

  /** `text` up to `length`, without the word the cut goes through. @param {string} text @param {number} length */
  static #cut(text, length) {
    let end = length;
    while (end > 0 && !/\s/.test(text[end - 1])) end--;
    return `${text.slice(0, end)}…`;
  }

  /**
   * V8 quotes the parsed text as `"…"`, `..."…"...` or a single character, itself full of quotation
   * marks. Everything from the first of them to the last known ending goes. @param {string} text
   */
  static #withoutJsonInput(text) {
    const end = text.lastIndexOf(LogFields.#JSON_ERROR);
    if (end < 0) return text;
    const starts = [text.indexOf('Unexpected token '), text.indexOf('"')].filter((i) => i >= 0 && i < end);
    return starts.length ? `${text.slice(0, Math.min(...starts))}…${text.slice(end)}` : text;
  }

  /** One word: the URL in it, or its query string. @param {string} token */
  static #token(token) {
    let from = 0;
    for (;;) {
      const at = token.indexOf('://', from);
      if (at < 0) break;
      let start = at;
      while (start > from && /[a-z0-9+.-]/i.test(token[start - 1])) start--;
      const scheme = token.slice(start, at);
      if (scheme.toLowerCase() !== 'file') return `${token.slice(0, start)}${scheme}://${LogFields.#host(token.slice(at + 3))}…`;
      from = at + 3; // a path on this machine, as in every stack; a URL may still follow it
    }
    const query = token.indexOf('?');
    return query >= 0 && token.indexOf('=', query) > 0 ? `${token.slice(0, query)}?…` : token;
  }

  /**
   * `host/` or `host:port/` of what follows a scheme, or nothing when it is not certain: a password may
   * hold any character, so an `@` behind the first `/`, `?` or `#` leaves open which part is the host.
   * @param {string} rest
   */
  static #host(rest) {
    const end = rest.search(/[/?#]/);
    const authority = end < 0 ? rest : rest.slice(0, end);
    if (end >= 0 && rest.includes('@', end)) return '';
    const host = authority.slice(authority.lastIndexOf('@') + 1).split(/["'<>(),;\\`{}|]/, 1)[0];
    return LogFields.#HOST.test(host) ? `${host}/` : '';
  }

  /**
   * One field: errors cleaned at any depth of plain objects and arrays, a `URL` as text. Other values
   * are the caller's own and stay.
   * @param {unknown} value @param {number} [depth] @returns {unknown}
   */
  static value(value, depth = 0) {
    if (value === null || typeof value !== 'object' || LogFields.#clean.has(value)) return value;
    if (value instanceof Error) return LogFields.error(value, depth);
    if (value instanceof URL) return LogFields.text(value.href);
    const proto = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) return value;
    if (depth >= LogFields.MAX_DEPTH) return '[…]';
    if (Array.isArray(value)) return value.map((v) => LogFields.value(v, depth + 1));
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, LogFields.value(v, depth + 1)]));
  }

  /** The fields of a log call or of a child logger. @param {object} fields @returns {Record<string, unknown>} */
  static fields(fields) {
    /** @type {Record<string, (v: unknown) => unknown>} */
    const serializers = LogFields.serializers;
    return Object.fromEntries(Object.entries(fields).map(([key, v]) => [key, v !== null && v !== undefined && Object.hasOwn(serializers, key) ? serializers[key](v) : LogFields.value(v)]));
  }

  /**
   * One log call, `(message)`, `(error)`, `(fields)` or either with a message, as fields and message.
   * Without a message an error's own is used, cleaned like any other.
   * @param {unknown} first @param {unknown} [message]
   * @returns {{ fields: Record<string, unknown>, msg: string|undefined }}
   */
  static call(first, message) {
    if (first === null || typeof first !== 'object') return { fields: {}, msg: first === undefined ? LogFields.#message(message) : LogFields.#message(first) };
    const fields = LogFields.fields(first instanceof Error ? { err: first } : first);
    const err = /** @type {{ message?: unknown }|undefined} */ (fields.err);
    return { fields, msg: LogFields.#message(message ?? err?.message) };
  }

  /** @param {unknown} message */
  static #message(message) {
    return message === undefined || message === null ? undefined : LogFields.text(String(message));
  }

  /**
   * pino's `logMethod` hook.
   * @this {import('fastify').FastifyBaseLogger}
   * @param {any[]} args @param {(...args: any[]) => void} method
   */
  static logMethod(args, method) {
    const { fields, msg } = LogFields.call(args[0], args[1]);
    // Cleaned texts are passed as they are: a `%s` in one is not a format, there are no further arguments.
    if (msg === undefined) method.call(this, fields);
    else method.call(this, fields, msg);
  }
}
