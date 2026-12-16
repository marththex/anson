import type { Writable } from 'node:stream';
import { LogController, type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { LogLevel } from './config.js';

/** Header names whose values must never reach a log line or error output. */
export const REDACTED_HEADERS = [
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'proxy-authorization',
] as const;

export const REDACTED_PLACEHOLDER = '[Redacted]';

/** Wildcard secret-bearing keys (design 9.6), one level deep. */
const SECRET_KEYS = ['*.secret', '*.password', '*.token'];

const HEADER_PARENTS = ['', 'req.', 'res.', 'request.', 'response.', '*.'];

/** Paths pino redacts, covering headers wherever a caller nests them. */
export const REDACT_PATHS: string[] = HEADER_PARENTS.flatMap((parent) =>
  REDACTED_HEADERS.map((h) => `${parent}headers["${h}"]`),
).concat(SECRET_KEYS);

/** Fastify's own pino logger options type, with the level narrowed and a stream for tests. */
export type LoggerOptions = Exclude<FastifyServerOptions['logger'], boolean | undefined> & {
  level: LogLevel;
  stream?: Writable;
};

export function createLoggerOptions(level: LogLevel, stream?: Writable): LoggerOptions {
  const options: LoggerOptions = {
    level,
    redact: { paths: REDACT_PATHS, censor: REDACTED_PLACEHOLDER },
  };
  if (stream) options.stream = stream;
  return options;
}

export interface FastifyLoggingOptions {
  logger: LoggerOptions;
  /** Silences Fastify's own request lines (they carry more than allowed); ours come from the hook. */
  logController: LogController;
}

/** Spread into the Fastify options; the request id is logged as requestId. */
export function fastifyLoggingOptions(level: LogLevel, stream?: Writable): FastifyLoggingOptions {
  return {
    logger: createLoggerOptions(level, stream),
    logController: new LogController({
      disableRequestLogging: true,
      requestIdLogLabel: 'requestId',
    }),
  };
}

/**
 * Registers the one request log line: method, route pattern, status, duration, request id.
 * No user id, IP, query string, headers or body.
 */
export function registerRequestLogging(app: FastifyInstance): void {
  app.addHook('onResponse', (request, reply, done) => {
    request.log.info(
      {
        method: request.method,
        route: request.routeOptions.url ?? 'unmatched',
        status: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime),
      },
      'request',
    );
    done();
  });
  // Name and code only: error messages can quote request data or secrets.
  app.addHook('onError', (request, reply, error, done) => {
    request.log.error(
      {
        method: request.method,
        route: request.routeOptions.url ?? 'unmatched',
        status: reply.statusCode,
        errorName: error.name,
        errorCode: error.code,
      },
      'request error',
    );
    done();
  });
}

/**
 * Prints the setup code straight to stdout, not through the level-filtered logger, so
 * `LOG_LEVEL=warn` or `silent` still shows it. It is the one secret printed by design.
 */
export function printSetupCode(code: string, out: Pick<Writable, 'write'> = process.stdout): void {
  out.write(`Anson setup code: ${code} (open /setup)\n`);
}
