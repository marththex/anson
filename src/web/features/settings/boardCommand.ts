import { api } from '../../api/client.js';
import { retryMessage } from '../../components/FormParts.js';
import type { CommandError, Result } from '../../../shared/index.js';

/** `POST /api/boards/:key/commands/:name` with the `{input}` envelope (web-api notes). */
export function runBoardCommand<T = unknown>(
  boardKey: string,
  name: string,
  input: unknown,
): Promise<Result<{ status: string; value?: T }, CommandError>> {
  return api.post(`/api/boards/${encodeURIComponent(boardKey)}/commands/${name}`, { input });
}

/** The messages that every settings action shares; callers add their own for specific codes. */
export function commonProblem(error: CommandError, fallback: string): string {
  switch (error.code) {
    case 'forbidden':
      return 'Only an Owner can change this.';
    case 'rate_limited':
      return retryMessage(error.retryAfterMs);
    case 'unauthenticated':
      return 'Your session has ended. Sign in again.';
    case 'not_found':
      return 'That no longer exists. The page was refreshed.';
    case 'version_conflict':
      return 'Someone else changed this while you were editing. Load the latest and try again.';
    case 'invalid_state':
      return error.message || 'That is not possible in the current state.';
    default:
      return fallback;
  }
}
