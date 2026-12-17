import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { commandError, httpStatusFor } from '../../shared/errors.js';
import type { CommandError, ErrorCode } from '../../shared/errors.js';

/** The JSON error body of design 5.4. */
export interface ErrorBody {
  error: {
    code: ErrorCode;
    /** Absent for `internal`: unexpected errors never leak their text. */
    message?: string;
    fields?: CommandError['fields'];
    current?: unknown;
    retryAfterMs?: number;
    requestId: string;
  };
}

/** Builds the response body. `internal` carries only the code and request id. */
export function errorBody(error: CommandError, requestId: string): ErrorBody {
  if (error.code === 'internal') return { error: { code: 'internal', requestId } };
  const body: ErrorBody['error'] = { code: error.code, message: error.message, requestId };
  if (error.fields !== undefined) body.fields = error.fields;
  if (error.current !== undefined) body.current = error.current;
  if (error.retryAfterMs !== undefined) body.retryAfterMs = error.retryAfterMs;
  return { error: body };
}

/** Sends a CommandError with its mapped HTTP status (`Retry-After` for rate limits). */
export function sendCommandError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: CommandError,
  status: number = httpStatusFor(error.code),
): FastifyReply {
  if (error.code === 'rate_limited' && error.retryAfterMs !== undefined) {
    void reply.header('retry-after', String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
  }
  return reply.status(status).send(errorBody(error, request.id));
}

/** Maps a Fastify framework error (parse, size, media type) to a design error. */
function frameworkError(error: FastifyError): { error: CommandError; status: number } | undefined {
  const status = error.statusCode;
  if (status === undefined || status < 400 || status >= 500) return undefined;
  if (status === 429) {
    const retryAfterMs = (error as { retryAfterMs?: unknown }).retryAfterMs;
    const limited = commandError('rate_limited', 'Too many requests. Try again later.');
    if (typeof retryAfterMs === 'number') limited.retryAfterMs = retryAfterMs;
    return { error: limited, status: 429 };
  }
  if (status === 413) {
    return {
      error: commandError('payload_too_large', 'The request body is too large.'),
      status: 413,
    };
  }
  if (status === 400) {
    return {
      error: commandError('validation_failed', 'The request body is malformed.'),
      status: 400,
    };
  }
  return { error: commandError('validation_failed', 'The request is not valid.'), status };
}

/** The app's error handler. Logging of the error itself is done by the `onError` hook. */
export function handleError(error: unknown, request: FastifyRequest, reply: FastifyReply): void {
  const mapped = error instanceof Error ? frameworkError(error as FastifyError) : undefined;
  if (mapped !== undefined) {
    void sendCommandError(request, reply, mapped.error, mapped.status);
    return;
  }
  void sendCommandError(request, reply, commandError('internal', 'Internal error'));
}
