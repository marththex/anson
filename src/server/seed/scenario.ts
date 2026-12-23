import { isRealDate } from '../../shared/commands/common.js';
import { SPRINT_MAX_YEAR, SPRINT_MIN_YEAR } from '../../shared/commands/sprints.js';
import type { ItemTypeName } from '../../shared/commands/common.js';

/** The demo scenario: who is on the team, what they build, and the calendar. Pure data and date
 * maths, no database. */

export const DEMO_BOARD_NAME = 'Demo board';
/** Never a default: dev and the e2e server pass it on purpose (`--password`). */
export const DEMO_PASSWORD = 'demo-password-1';
/** The fixed default for the clock anchor (a Monday): the same seed gives the same data on any day. */
export const DEFAULT_ANCHOR = '2026-03-09';

export interface DemoPerson {
  username: string;
  displayName: string;
  role: 'owner' | 'member';
}

export const DEMO_PEOPLE: readonly DemoPerson[] = [
  { username: 'demo-alex', displayName: 'Alex Rivera', role: 'owner' },
  { username: 'demo-priya', displayName: 'Priya Nair', role: 'member' },
  { username: 'demo-jordan', displayName: 'Jordan Lee', role: 'member' },
  { username: 'demo-sam', displayName: 'Sam Okafor', role: 'member' },
  { username: 'demo-mei', displayName: 'Mei Tanaka', role: 'member' },
  { username: 'demo-luis', displayName: 'Luis Duarte', role: 'member' },
];

export interface ScenarioItem {
  type: Exclude<ItemTypeName, 'epic'>;
  title: string;
}
export interface ScenarioEpic {
  title: string;
  items: readonly ScenarioItem[];
}

const S = 'story';
const B = 'bug';
const T = 'task';
const P = 'spike';
const group = (rows: ReadonlyArray<readonly [ScenarioItem['type'], string]>): ScenarioItem[] =>
  rows.map(([type, title]) => ({ type, title }));

export const DEMO_EPICS: readonly ScenarioEpic[] = [
  {
    title: 'Onboarding and accounts',
    items: group([
      [S, 'Sign up with email and password'],
      [S, 'Invite teammates by email link'],
      [S, 'Pick a workspace name and logo'],
      [S, 'Single sign-on with Google'],
      [T, 'Add a password strength meter to the sign-up form'],
      [T, 'Send a welcome email after sign-up'],
      [B, 'Invite link still works after it expires'],
      [B, 'Sign-up form accepts emails with trailing spaces'],
      [S, 'Guided first-run checklist'],
      [P, 'Compare hosted identity providers for SSO'],
      [T, 'Write copy for the onboarding checklist'],
      [T, 'Track onboarding drop-off with funnel events'],
      [S, 'Let users delete their account and data'],
      [B, 'Avatar upload fails for HEIC images'],
    ]),
  },
  {
    title: 'Search and filters',
    items: group([
      [S, 'Search items by title and description'],
      [S, 'Save a filter as a named view'],
      [S, 'Filter by assignee, label and priority'],
      [T, 'Add an index for title search'],
      [B, 'Search ignores accented characters'],
      [S, 'Recent searches dropdown'],
      [T, 'Highlight matching words in results'],
      [P, 'Evaluate Postgres full text search against trigram'],
      [B, 'Empty search shows an unhelpful message'],
      [S, 'Keyboard shortcut to open search'],
      [T, 'Debounce search input requests'],
      [S, 'Sort results by relevance or date'],
      [B, 'Filters reset when the page reloads'],
      [T, 'Add a search latency dashboard'],
    ]),
  },
  {
    title: 'Notifications',
    items: group([
      [S, 'Email digest of the day’s changes'],
      [S, 'Notify me when I am assigned an item'],
      [S, 'Per-board notification settings'],
      [T, 'Build the digest email template'],
      [B, 'Duplicate notification when two people comment at once'],
      [S, 'In-app notification centre'],
      [T, 'Mark all notifications as read'],
      [P, 'Try web push on mobile browsers'],
      [B, 'Unsubscribe link returns a 404'],
      [S, 'Quiet hours for notifications'],
      [T, 'Rate limit notification emails per user'],
      [S, 'Mention teammates with @ in comments'],
      [B, 'Mention list shows removed members'],
      [T, 'Add a notification preview to settings'],
    ]),
  },
  {
    title: 'Reporting and exports',
    items: group([
      [S, 'Export the board to CSV'],
      [S, 'Weekly velocity chart'],
      [S, 'Share a read-only report link'],
      [T, 'Add a date range picker to reports'],
      [B, 'CSV export breaks on titles with commas'],
      [S, 'Burndown chart for the current sprint'],
      [T, 'Cache report queries for one minute'],
      [P, 'Spike on PDF export options'],
      [B, 'Velocity chart shows sprints in the wrong order'],
      [S, 'Cycle time by item type'],
      [T, 'Label chart axes and add a table view'],
      [S, 'Schedule a report email every Monday'],
      [B, 'Report totals ignore archived items'],
      [T, 'Document the export columns'],
    ]),
  },
  {
    title: 'Performance and reliability',
    items: group([
      [S, 'Show skeletons while the board loads'],
      [T, 'Add a database index for board item queries'],
      [B, 'Board scroll stutters with 500 items'],
      [T, 'Compress API responses'],
      [S, 'Offline banner when the connection drops'],
      [P, 'Profile slow queries in the activity feed'],
      [B, 'Memory grows on long-lived live connections'],
      [T, 'Check the nightly database backups'],
      [S, 'Retry failed saves automatically'],
      [T, 'Add a health check for background jobs'],
      [B, 'Timeouts on large imports'],
      [T, 'Load test the board endpoint'],
      [S, 'Lazy-load comment history'],
      [B, 'Race when two people drag the same card'],
    ]),
  },
  {
    title: 'Accessibility and polish',
    items: group([
      [S, 'Keyboard drag and drop for cards'],
      [S, 'Dark mode'],
      [S, 'High contrast theme'],
      [T, 'Audit colour contrast on status badges'],
      [B, 'Focus is lost after closing the item dialog'],
      [T, 'Add a skip link to the main content'],
      [S, 'Screen reader announcements for moved cards'],
      [P, 'Test with three screen readers'],
      [B, 'Tooltips are unreachable by keyboard'],
      [T, 'Respect the reduced motion preference'],
      [S, 'Compact density option for the board'],
      [B, 'Date picker is unusable on narrow screens'],
      [T, 'Add visible focus rings'],
      [S, 'Translate the UI into Spanish'],
    ]),
  },
];

/** Goals of sprints 1 to 6, then the planned sprint 7. */
export const SPRINT_GOALS: readonly string[] = [
  'Get new users signed in and inviting teammates',
  'Make finding work fast',
  'Keep the team informed',
  'Show how the team is doing',
  'Make the board feel solid',
  'Make the board usable for everyone',
  'Polish and fix what we found',
];

export const BLOCKED_REASONS: readonly string[] = [
  'Waiting for design review',
  'Waiting on the staging environment',
  'Blocked by a third-party API outage',
  'Needs a decision from product',
  'Waiting for test data',
  'Dependency upgrade pending',
];

export const COMMENTS: readonly string[] = [
  'Picked this up, should be done tomorrow.',
  'Added a note to the description about edge cases.',
  'Needs a quick review when you have a minute.',
  'Checked on staging, looks good.',
  'Can we split this into two items?',
  'Found a related problem, linked it.',
  'Estimate bumped after looking at the code.',
  'Pairing on this this afternoon.',
];

export const CRITERIA: readonly string[] = [
  'Works on the latest Chrome and Firefox',
  'Covered by automated tests',
  'Reviewed by a second person',
  'Documented in the user guide',
  'Accessible with the keyboard',
];

export const POINTS_BY_TYPE: Record<
  Exclude<ItemTypeName, 'epic'>,
  { values: readonly number[]; weights: readonly number[] }
> = {
  story: { values: [1, 2, 3, 5, 8], weights: [1, 3, 4, 3, 1] },
  bug: { values: [0.5, 1, 2, 3, 5], weights: [1, 3, 3, 2, 1] },
  task: { values: [0.5, 1, 2, 3], weights: [2, 4, 3, 1] },
  spike: { values: [2, 3, 5], weights: [2, 3, 1] },
};

// --------------------------------------------------------------------------------------------
// Calendar
// --------------------------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
export { DAY_MS, HOUR_MS, MINUTE_MS };

/** Offsets from a sprint's Monday to its ten working days (Monday to Friday, twice). */
export const WORKING_OFFSETS: readonly number[] = [0, 1, 2, 3, 4, 7, 8, 9, 10, 11];
export const COMPLETED_SPRINTS = 5;

export const parseDay = (day: string): number => {
  const [y, m, d] = day.split('-').map(Number);
  return Date.UTC(y as number, (m as number) - 1, d);
};
export const formatDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The Monday on or before a UTC midnight. */
export function mondayOnOrBefore(dayMs: number): number {
  const dow = new Date(dayMs).getUTCDay(); // 0 = Sunday
  return dayMs - ((dow + 6) % 7) * DAY_MS;
}

export function validateAnchor(anchor: string): string | null {
  if (!isRealDate(anchor)) return 'The anchor must be a date (YYYY-MM-DD) or "today".';
  const year = Number(anchor.slice(0, 4));
  if (year < SPRINT_MIN_YEAR + 1 || year > SPRINT_MAX_YEAR - 1) {
    return `The anchor year must be ${SPRINT_MIN_YEAR + 1} to ${SPRINT_MAX_YEAR - 1}.`;
  }
  return null;
}

export interface Timeline {
  /** Mondays: sprints 1 to 5 (completed) and 6 (active). */
  sprintStarts: string[];
  /** The board is created here (the Monday a week before sprint 1). */
  startMs: number;
  /** The fake clock when seeding ends: day 6 of 10 of the active sprint, at noon UTC. */
  nowMs: number;
}

/**
 * The calendar for an anchor date D. W is the Monday on or before D; the active sprint started
 * the Monday before W, so "now" is W at noon, working day 6 of 10; the five completed sprints
 * run back from there, two weeks each.
 */
export function buildTimeline(anchor: string): Timeline {
  const w = mondayOnOrBefore(parseDay(anchor));
  const activeStart = w - 7 * DAY_MS;
  const sprintStarts: string[] = [];
  for (let i = 0; i <= COMPLETED_SPRINTS; i += 1) {
    sprintStarts.push(formatDay(activeStart - (COMPLETED_SPRINTS - i) * 14 * DAY_MS));
  }
  return {
    sprintStarts,
    startMs: parseDay(sprintStarts[0] as string) - 7 * DAY_MS + 9 * HOUR_MS,
    nowMs: w + 12 * HOUR_MS,
  };
}
