import { QueryClient } from '@tanstack/react-query';
import type { QueryFunctionContext } from '@tanstack/react-query';
import { api } from './client.js';
import type { ErrorCode } from '../../shared/index.js';

/** The error TanStack Query holds when an API read fails. `code` is the design 5.4 code. */
export class ApiQueryError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'ApiQueryError';
    this.code = code;
  }
}

/** A query function for a GET path. The abort signal goes to `fetch` (design 16.1). */
export function getJson<T>(path: string): (context: QueryFunctionContext) => Promise<T> {
  return async ({ signal }) => {
    const result = await api.get<T>(path, signal);
    if (!result.ok) throw new ApiQueryError(result.error.code, result.error.message);
    return result.value;
  };
}

const PERMANENT: readonly ErrorCode[] = ['unauthenticated', 'forbidden', 'not_found'];

export function isNotFound(error: unknown): boolean {
  return error instanceof ApiQueryError && error.code === 'not_found';
}

/** A shared client: no retry for answers that will not change (401, 403, 404), two otherwise. */
export function createQueryClient(overrides: { retry?: boolean } = {}): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        refetchOnWindowFocus: false,
        retry:
          overrides.retry === false
            ? false
            : (count, error) =>
                count < 2 && !(error instanceof ApiQueryError && PERMANENT.includes(error.code)),
      },
    },
  });
}
