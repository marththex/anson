import { useQuery } from '@tanstack/react-query';
import type { UseQueryResult } from '@tanstack/react-query';
import { getJson } from '../../api/query.js';
import { SPRINT_MAX_YEAR, SPRINT_MIN_YEAR } from '../../../shared/index.js';
import type { CommandError, Result } from '../../../shared/index.js';
import { queryKeys } from '../live/queryKeys.js';

/** Bounds for the sprint date inputs (the server accepts years 2000 to 2999). */
export const DATE_MIN = `${SPRINT_MIN_YEAR}-01-01`;
export const DATE_MAX = `${SPRINT_MAX_YEAR}-12-31`;

export interface CapacityMember {
  userId: string;
  username: string;
  displayName: string;
  role: string;
  daysOff: number;
  focusFactor: number;
  availableDays: number;
  capacityDays: number;
}

export interface DetailItem {
  id: string;
  key: string;
  title: string;
  points: number | null;
  statusGroup: string;
  archived?: boolean;
}

export interface Commitment {
  itemId: string;
  key: string;
  title: string;
  points: number | null;
  archived: boolean;
}

/** `GET /api/boards/:key/sprints/:id` (design 5.x, P2-15): what the planning UI shows. */
export interface SprintDetail {
  id: string;
  number: number;
  name: string;
  goal: string | null;
  state: string;
  startDate: string;
  endDate: string;
  version: number;
  commitments: { projected: boolean; itemCount: number; points: number; items: Commitment[] };
  totals: {
    itemCount: number;
    points: number;
    unestimated: number;
    completed: { itemCount: number; points: number };
  };
  items: DetailItem[];
  capacity: {
    workingDays: number;
    members: CapacityMember[];
    team: { availableDays: number; capacityDays: number };
  };
}

export function sprintDetailKey(boardKey: string, sprintId: string): readonly unknown[] {
  return [...queryKeys.sprints(boardKey), 'detail', sprintId];
}

/** The sprint detail read, or nothing while `sprintId` is undefined (the Backlog section). */
export function useSprintDetail(
  boardKey: string,
  sprintId: string | undefined,
): UseQueryResult<{ sprint: SprintDetail }> {
  return useQuery({
    queryKey: sprintDetailKey(boardKey, sprintId ?? ''),
    queryFn: getJson<{ sprint: SprintDetail }>(
      `/api/boards/${encodeURIComponent(boardKey)}/sprints/${encodeURIComponent(sprintId ?? '')}`,
    ),
    enabled: sprintId !== undefined,
  });
}

/** Posts a sprint command; refreshes the lists on success and on failure. */
export type SprintRunner = (
  name: string,
  input: unknown,
) => Promise<Result<Record<string, unknown> | undefined, CommandError>>;

/** What the planning panel and dialogs need from the page. */
export interface PlanningActions {
  run: SprintRunner;
  /** Shows a message in the page's shared notice region. */
  say: (text: string) => void;
  /** Asks for focus on `heading:<sprintId or none>` once the lists have settled. */
  focus: (id: string) => void;
  /** Shows an error in the page notice (a failure that arrives after its dialog closed). */
  fail: (text: string) => void;
}

const FIELD_LABELS: Record<string, string> = {
  name: 'Name',
  goal: 'Goal',
  startDate: 'Start date',
  endDate: 'End date',
  notes: 'Notes',
  daysOff: 'Days off',
  focusFactor: 'Focus factor',
  userId: 'Person',
};

/** API names that can appear in server text, in the words a person uses. */
function plainWords(text: string): string {
  return text
    .replace(/\bstartDate\b/g, 'the start date')
    .replace(/\bendDate\b/g, 'the end date')
    .replace(/\ballowEmpty\b/g, 'the confirmation');
}

/** The form fields a failed command points at (server paths). */
export function problemFields(error: CommandError): string[] {
  const paths = (error.fields ?? []).map((f) => f.path.split('.').pop() ?? '');
  // An overlap names the start date, but either date may be the cause.
  return paths.includes('startDate') && /overlap/i.test(error.message)
    ? [...paths, 'endDate']
    : paths;
}

/** Plain-language text for a failed sprint command (shown inside the dialog or panel). */
export function problemText(error: CommandError, subject: string): string {
  switch (error.code) {
    case 'version_conflict':
      return `${subject} was changed by someone else. The latest version has been loaded; check it and try again.`;
    case 'not_found':
      return `${subject} no longer exists.`;
    case 'forbidden':
      return 'You do not have permission to do this.';
    case 'validation_failed': {
      const fields = error.fields ?? [];
      if (fields.some((f) => f.path === 'allowEmpty')) {
        return 'This sprint has no items to commit. Confirm that you want to start it with no items.';
      }
      // The sentence already says the dates overlap; the field text would blame one date.
      const overlap = /overlap/i.test(error.message);
      const details = overlap
        ? []
        : fields.map((f) => {
            const label = FIELD_LABELS[f.path.split('.').pop() ?? ''];
            return label ? `${label} ${plainWords(f.message)}.` : `${plainWords(f.message)}.`;
          });
      return [plainWords(error.message), ...details].join(' ');
    }
    default:
      return plainWords(error.message);
  }
}

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

export function dayText(n: number): string {
  return plural(n, 'day');
}
