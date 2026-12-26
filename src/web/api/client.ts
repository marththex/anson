import { useCallback, useEffect, useRef } from 'react';
import { ERROR_CODES, commandError, err, ok } from '../../shared/index.js';
import type { CommandError, ErrorCode, Result } from '../../shared/index.js';

export interface RequestOptions {
  body?: unknown;
  signal?: AbortSignal;
}

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && (ERROR_CODES as readonly string[]).includes(value);
}

/** Converts a design 5.4 error body (or anything else) into a CommandError. */
function parseError(status: number, payload: unknown): CommandError {
  const raw =
    typeof payload === 'object' && payload !== null
      ? (payload as { error?: Record<string, unknown> }).error
      : undefined;
  if (raw && isErrorCode(raw.code)) {
    const error = commandError(
      raw.code,
      typeof raw.message === 'string' ? raw.message : 'Something went wrong.',
    );
    if (Array.isArray(raw.fields)) error.fields = raw.fields as CommandError['fields'];
    if (raw.current !== undefined) error.current = raw.current;
    if (typeof raw.retryAfterMs === 'number') error.retryAfterMs = raw.retryAfterMs;
    return error;
  }
  return commandError('internal', `Request failed (${status}).`);
}

/** Thin `fetch` wrapper: JSON in and out, CSRF header, errors as `Result`. */
export class ApiClient {
  private csrfToken: string | undefined;

  setCsrfToken(token: string | undefined): void {
    this.csrfToken = token;
  }

  async request<T>(
    method: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<Result<T, CommandError>> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    const init: RequestInit = { method, headers, credentials: 'same-origin' };
    if (options.signal) init.signal = options.signal;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    if (UNSAFE_METHODS.has(method.toUpperCase()) && this.csrfToken) {
      headers['X-CSRF-Token'] = this.csrfToken;
    }
    let response: Response;
    try {
      response = await fetch(path, init);
    } catch (cause) {
      if (options.signal?.aborted) throw cause;
      return err(commandError('internal', 'The server could not be reached.'));
    }
    let payload: unknown;
    try {
      const text = await response.text();
      payload = text === '' ? undefined : JSON.parse(text);
    } catch {
      payload = undefined;
    }
    if (!response.ok) return err(parseError(response.status, payload));
    return ok(payload as T);
  }

  /**
   * POSTs JSON and returns the live `text/event-stream` response (the caller reads `body`). An
   * error answer (4xx, 5xx) is parsed like any other request. The signal also stops the reading.
   */
  async openStream(
    path: string,
    body: unknown,
    signal: AbortSignal,
  ): Promise<Result<Response, CommandError>> {
    const headers: Record<string, string> = {
      Accept: 'text/event-stream',
      'Content-Type': 'application/json',
    };
    if (this.csrfToken) headers['X-CSRF-Token'] = this.csrfToken;
    let response: Response;
    try {
      response = await fetch(path, {
        method: 'POST',
        headers,
        credentials: 'same-origin',
        body: JSON.stringify(body),
        signal,
      });
    } catch (cause) {
      if (signal.aborted) throw cause;
      return err(commandError('internal', 'The server could not be reached.'));
    }
    if (response.ok) return ok(response);
    let payload: unknown;
    try {
      const text = await response.text();
      payload = text === '' ? undefined : JSON.parse(text);
    } catch {
      payload = undefined;
    }
    return err(parseError(response.status, payload));
  }

  get<T>(path: string, signal?: AbortSignal): Promise<Result<T, CommandError>> {
    return this.request<T>('GET', path, signal ? { signal } : {});
  }

  post<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<Result<T, CommandError>> {
    const options: RequestOptions = {};
    if (body !== undefined) options.body = body;
    if (signal) options.signal = signal;
    return this.request<T>('POST', path, options);
  }
}

export const api = new ApiClient();

/**
 * For non-Query fetches: `begin()` returns a check that is true only while that
 * call is the newest one and the component is still mounted.
 */
export function useLatest(): () => () => boolean {
  const counter = useRef(0);
  useEffect(() => {
    const ref = counter;
    if (ref.current < 0) ref.current = 0;
    return () => {
      ref.current = -1;
    };
  }, []);
  return useCallback(() => {
    if (counter.current < 0) return () => false;
    counter.current += 1;
    const mine = counter.current;
    return () => counter.current === mine;
  }, []);
}
