import pg from 'pg';
import { fakeClock } from '../../shared/clock.js';
import type { FakeClock } from '../../shared/clock.js';
import { DEFAULT_BOARD_COLUMNS } from '../../shared/commands/boards.js';
import type { ItemTypeName } from '../../shared/commands/common.js';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import { hashPassword, validatePassword } from '../auth/password.js';
import { executeCommand } from '../commands/pipeline.js';
import type { Pool } from '../db/pool.js';
import { createRng } from './prng.js';
import type { Rng } from './prng.js';
import {
  BLOCKED_REASONS,
  COMMENTS,
  COMPLETED_SPRINTS,
  CRITERIA,
  DAY_MS,
  DEFAULT_ANCHOR,
  DEMO_BOARD_NAME,
  DEMO_EPICS,
  DEMO_PEOPLE,
  HOUR_MS,
  MINUTE_MS,
  POINTS_BY_TYPE,
  SPRINT_GOALS,
  WORKING_OFFSETS,
  buildTimeline,
  parseDay,
  validateAnchor,
} from './scenario.js';
import type { ScenarioItem, Timeline } from './scenario.js';

/**
 * The deterministic demo data generator (REQ-CMD-13). Every board write is a command run through
 * `executeCommand` with an injected fake clock, so events, `done_at`, `started_at` and
 * `completed_at` carry the backdated times. Users are the only rows written directly (instance
 * data, not board data). The same seed and anchor give the same titles, points, assignments,
 * moves and timestamps; ids are random UUIDs and password hashes carry random salts.
 */

export interface SeedOptions {
  /** Any text or number; a whole number is used as is, other text is hashed. */
  seed: string | number;
  boardKey: string;
  /** `YYYY-MM-DD`: the active sprint is at day 6 of 10 on the Monday on or before this date. */
  anchor?: string;
  /** Make the demo Owner an instance Admin (the e2e server signs in as them). */
  ownerAdmin?: boolean;
  /** The demo users' password (10 to 128 characters). Used for users this run creates. */
  password: string;
  /** How long to wait for another seed on the instance (default 10 minutes). */
  lockTimeoutMs?: number;
  /** Skip the safety checks (production, real users, a real Admin); never the no-Admin check. */
  force?: boolean;
  /** True when the process runs with NODE_ENV=production. */
  production?: boolean;
  /** Do nothing, successfully, when any human user exists (the dev server's first start). */
  onlyIfEmpty?: boolean;
  /** The real time, for `--anchor today`: the fake clock never ends after it. */
  cap?: Date;
  log?: (line: string) => void;
}

export interface SeedSummary {
  boardKey: string;
  /** False when the board key existed already and nothing was written. */
  created: boolean;
  /** Why nothing was written, when `created` is false. */
  skipped?: 'exists' | 'has_users';
  /** Users this run created (the others already existed and keep their password). */
  usersCreated: number;
  seed: string | number;
  anchor: string;
  members: number;
  sprints: { completed: number; active: number; planned: number };
  items: { total: number; epics: number; backlog: number };
  events: number;
  commands: number;
  /** The fake clock when seeding ended. */
  now: string;
  owner: { username: string; password: string };
}

type Col = 'todo' | 'prog' | 'review' | 'done';
type WorkType = Exclude<ItemTypeName, 'epic'>;

interface Person {
  id: string;
  name: string;
  admin: boolean;
}
interface SSprint {
  id: string;
  number: number;
  /** Monday, `YYYY-MM-DD`. */
  start: string;
}
interface SItem {
  id: string;
  type: ItemTypeName;
  title: string;
  epic: number;
  points: number | null;
  assignee: Person | null;
  sprint: SSprint | null;
  col: Col;
  /** Working-day index from which the blocker is gone; Infinity never. Null when not blocked. */
  blockedUntil: number | null;
}

const EPIC_LABELS = ['onboarding', 'search', 'notifications', 'reporting', 'reliability', 'a11y'];
const PRIORITY_NAMES = ['lowest', 'low', 'medium', 'high', 'highest'] as const;
const PRIORITY_WEIGHTS = [1, 3, 8, 4, 1];
const DAY_END = 17 * HOUR_MS + 15 * MINUTE_MS;

function must<T>(value: T | undefined | null, what: string): T {
  if (value === undefined || value === null) throw new Error(`seed: missing ${what}`);
  return value;
}

class DemoSeeder {
  private readonly rng: Rng;
  private readonly clock: FakeClock;
  private readonly timeline: Timeline;
  private readonly people: Person[] = [];
  private readonly items: SItem[] = [];
  private readonly epicIds: string[] = [];
  private readonly sprints: SSprint[] = [];
  private readonly pool: { epic: number; item: ScenarioItem }[] = [];
  private cols: Record<Col, string> = { todo: '', prog: '', review: '', done: '' };
  private commands = 0;
  /** Set when a command answered `key_taken`: another run made the board first. */
  sawKeyTaken = false;

  constructor(
    private readonly db: Pool,
    private readonly options: SeedOptions,
    anchor: string,
  ) {
    this.rng = createRng(options.seed);
    const timeline = buildTimeline(anchor);
    this.timeline =
      options.cap === undefined
        ? timeline
        : { ...timeline, nowMs: Math.min(timeline.nowMs, options.cap.getTime()) };
    this.clock = fakeClock(this.timeline.startMs);
    // Interleave the epics: shuffle the whole pool once.
    const entries = DEMO_EPICS.flatMap((epic, i) => epic.items.map((item) => ({ epic: i, item })));
    this.pool.push(...this.rng.shuffle(entries));
  }

  get commandCount(): number {
    return this.commands;
  }

  nowIso(): string {
    return this.clock.now().toISOString();
  }

  // ------------------------------------------------------------------------------------------
  // Plumbing
  // ------------------------------------------------------------------------------------------

  private get owner(): Person {
    return must(this.people[0], 'owner');
  }

  private async tryRun<T>(who: Person, name: string, input: unknown): Promise<Result<T>> {
    const result = await executeCommand(name, input, {
      actor: { type: 'user', userId: who.id, instanceRole: who.admin ? 'admin' : 'user' },
      boardKey: name === 'board.create' ? '' : this.options.boardKey,
      clock: this.clock,
      requestId: `seed-${this.commands + 1}`,
      pool: this.db,
    });
    if (!result.ok) {
      if (result.error.code === 'key_taken') this.sawKeyTaken = true;
      return result;
    }
    if (result.value.status !== 'applied') {
      return err(commandError('internal', `${name} was not applied`));
    }
    this.commands += 1;
    return ok(result.value.value as T);
  }

  private async run<T>(who: Person, name: string, input: unknown): Promise<T> {
    const result = await this.tryRun<T>(who, name, input);
    if (!result.ok) {
      const fields = (result.error.fields ?? []).map((f) => `${f.path}: ${f.message}`).join('; ');
      throw new Error(
        `seed: ${name} failed: ${result.error.code} ${result.error.message} ${fields}`,
      );
    }
    return result.value;
  }

  private setClock(ms: number): void {
    if (ms < this.clock.now().getTime()) throw new Error('seed: the clock cannot go backwards');
    this.clock.set(new Date(ms));
  }

  private setClockAtLeast(ms: number): void {
    this.clock.set(new Date(Math.max(this.clock.now().getTime(), ms)));
  }

  /** A few minutes pass, then the action runs unless the day's time limit is over. */
  private async act(limit: number, fn: () => Promise<void>): Promise<boolean> {
    this.clock.advance(this.rng.int(1, 7) * MINUTE_MS);
    if (this.clock.now().getTime() > limit) return false;
    await fn();
    return true;
  }

  private async itemVersion(id: string): Promise<number> {
    const r = await this.db.query<{ version: number }>('SELECT version FROM items WHERE id = $1', [
      id,
    ]);
    return must(r.rows[0], 'item row').version;
  }

  private async sprintVersion(id: string): Promise<number> {
    const r = await this.db.query<{ version: number }>(
      'SELECT version FROM sprints WHERE id = $1',
      [id],
    );
    return must(r.rows[0], 'sprint row').version;
  }

  // ------------------------------------------------------------------------------------------
  // Setup and the main loop
  // ------------------------------------------------------------------------------------------

  usersCreated = 0;

  private async ensureUsers(): Promise<void> {
    const hashed = await hashPassword(this.options.password);
    if (!hashed.ok) throw new Error(`seed: ${hashed.error.message}`);
    const find = async (username: string): Promise<{ id: string; role: string } | undefined> =>
      (
        await this.db.query<{ id: string; role: string }>(
          'SELECT id::text AS id, role FROM users WHERE username = $1',
          [username],
        )
      ).rows[0];
    for (const [i, person] of DEMO_PEOPLE.entries()) {
      const wantAdmin = i === 0 && this.options.ownerAdmin === true;
      let found = await find(person.username);
      if (found === undefined) {
        // Two seeders at once: the loser inserts nothing and reads the winner's row.
        const inserted = await this.db.query(
          `INSERT INTO users (kind, username, email, display_name, password_hash, role,
                              created_at, updated_at)
           VALUES ('human', $1, NULL, $2, $3, $4, $5, $5) ON CONFLICT DO NOTHING`,
          [
            person.username,
            person.displayName,
            hashed.value,
            wantAdmin ? 'admin' : 'user',
            this.clock.now(),
          ],
        );
        if ((inserted.rowCount ?? 0) > 0) this.usersCreated += 1;
        found = must(await find(person.username), 'user row');
      } else if (wantAdmin && found.role !== 'admin') {
        // Asked for explicitly (and checked by `checkSafety`): an existing demo Owner is promoted.
        await this.db.query("UPDATE users SET role = 'admin', updated_at = $2 WHERE id = $1", [
          found.id,
          this.clock.now(),
        ]);
        found = { ...found, role: 'admin' };
      }
      this.people.push({ id: found.id, name: person.displayName, admin: found.role === 'admin' });
    }
  }

  async seed(): Promise<void> {
    const log = this.options.log ?? (() => undefined);
    const { nowMs } = this.timeline;
    await this.ensureUsers();

    const created = await this.run<{ columnIds: string[] }>(this.owner, 'board.create', {
      name: DEMO_BOARD_NAME,
      key: this.options.boardKey,
      timezone: 'UTC',
      workingDays: [1, 2, 3, 4, 5],
      sprintLengthDays: 14,
      sprintStartDow: 1,
      columns: DEFAULT_BOARD_COLUMNS.map((c) =>
        c.wipLimit === undefined ? c : { ...c, wipLimit: c.wipLimit + 3 },
      ),
      autonomyMode: 'autopilot',
    });
    const ids = created.columnIds;
    this.cols = {
      todo: must(ids[0], 'To Do column'),
      prog: must(ids[1], 'In Progress column'),
      review: must(ids[2], 'Review column'),
      done: must(ids[3], 'Done column'),
    };
    for (const person of this.people.slice(1)) {
      this.clock.advance(MINUTE_MS);
      await this.run(this.owner, 'member.add', { userId: person.id, role: 'member' });
    }
    for (const [i, epic] of DEMO_EPICS.entries()) {
      this.clock.advance(2 * MINUTE_MS);
      const r = await this.run<{ itemId: string }>(this.owner, 'item.create', {
        type: 'epic',
        title: epic.title,
        priority: 'high',
        labels: [must(EPIC_LABELS[i], 'label')],
      });
      this.epicIds.push(r.itemId);
    }
    this.sprints.push(await this.createSprint(0));

    // The first refinement: the backlog the team starts from.
    this.setClock(this.timeline.startMs + DAY_MS + HOUR_MS);
    await this.refine(30);

    for (let k = 0; k <= COMPLETED_SPRINTS; k += 1) {
      const sprint = must(this.sprints[k], `sprint ${k + 1}`);
      const active = k === COMPLETED_SPRINTS;
      const monday = parseDay(sprint.start);
      this.setClockAtLeast(monday + 8 * HOUR_MS + 45 * MINUTE_MS);
      await this.plan(sprint);
      this.setClockAtLeast(monday + 9 * HOUR_MS + 20 * MINUTE_MS);
      await this.run(this.owner, 'sprint.start', {
        sprintId: sprint.id,
        expectedVersion: await this.sprintVersion(sprint.id),
      });
      const days = active ? 6 : WORKING_OFFSETS.length;
      for (let di = 0; di < days; di += 1) {
        const dayMs = monday + must(WORKING_OFFSETS[di], 'offset') * DAY_MS;
        const limit = active && di === days - 1 ? nowMs - 30 * MINUTE_MS : dayMs + DAY_END;
        await this.day(sprint, k, di, limit);
      }
      if (!active) await this.close(sprint, k);
      log(`sprint ${sprint.number}: ${active ? 'active, day 6 of 10' : 'completed'}`);
    }
    await this.standingBlocker(must(this.sprints[COMPLETED_SPRINTS], 'active sprint'));
    await this.link();
    this.setClockAtLeast(nowMs);
  }

  // ------------------------------------------------------------------------------------------
  // Items
  // ------------------------------------------------------------------------------------------

  private async createSprint(index: number): Promise<SSprint> {
    const known = this.timeline.sprintStarts[index];
    const start =
      known ??
      new Date(parseDay(must(this.sprints[index - 1], 'previous sprint').start) + 14 * DAY_MS)
        .toISOString()
        .slice(0, 10);
    const r = await this.run<{ sprintId: string; number: number }>(this.owner, 'sprint.create', {
      startDate: start,
      goal: SPRINT_GOALS[index] ?? '',
    });
    return { id: r.sprintId, number: r.number, start };
  }

  private samplePoints(type: WorkType): number {
    const scale = POINTS_BY_TYPE[type];
    return this.rng.weighted(scale.values, scale.weights);
  }

  private takeFromPool(type?: ItemTypeName): { epic: number; item: ScenarioItem } {
    const at = type === undefined ? 0 : this.pool.findIndex((p) => p.item.type === type);
    const [entry] = this.pool.splice(Math.max(at, 0), 1);
    if (entry !== undefined) return entry;
    // The list ran out (only with a very long scenario): a follow-up item keeps the run going.
    const epic = this.rng.int(0, DEMO_EPICS.length - 1);
    return {
      epic,
      item: { type: 'task', title: `Follow-up ${this.items.length + 1} on epic ${epic + 1}` },
    };
  }

  private async createItem(
    who: Person,
    entry: { epic: number; item: ScenarioItem },
    extra: { sprint?: SSprint; assignee?: Person; estimated?: boolean } = {},
  ): Promise<SItem> {
    const { type, title } = entry.item;
    const estimated = extra.estimated === true || this.rng.chance(0.65);
    const points = estimated ? this.samplePoints(type) : null;
    let parentId = must(this.epicIds[entry.epic], 'epic');
    if (type === 'task' && this.rng.chance(0.35)) {
      const stories = this.items.filter((i) => i.epic === entry.epic && i.type === 'story');
      if (stories.length > 0) parentId = this.rng.pick(stories).id;
    }
    const criteriaCount = type === 'story' ? this.rng.int(2, 3) : type === 'bug' ? 1 : 0;
    const criteria = this.rng.shuffle(CRITERIA).slice(0, criteriaCount);
    const r = await this.run<{ itemId: string }>(who, 'item.create', {
      type,
      title,
      description: `Part of ${must(DEMO_EPICS[entry.epic], 'epic').title}.`,
      parentId,
      ...(points === null ? {} : { points }),
      priority: this.rng.weighted(PRIORITY_NAMES, PRIORITY_WEIGHTS),
      labels: [must(EPIC_LABELS[entry.epic], 'label')],
      criteria: criteria.map((text) => ({ text })),
      ...(extra.sprint === undefined ? {} : { sprintId: extra.sprint.id }),
      ...(extra.assignee === undefined ? {} : { assigneeId: extra.assignee.id }),
    });
    const item: SItem = {
      id: r.itemId,
      type,
      title,
      epic: entry.epic,
      points,
      assignee: extra.assignee ?? null,
      sprint: extra.sprint ?? null,
      col: 'todo',
      blockedUntil: null,
    };
    this.items.push(item);
    return item;
  }

  /** Backlog refinement: new items arrive, and a few unestimated ones get points. */
  private async refine(count: number): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      this.clock.advance(this.rng.int(1, 4) * MINUTE_MS);
      const who = this.rng.chance(0.5) ? this.owner : this.rng.pick(this.people);
      await this.createItem(who, this.takeFromPool());
    }
    const unestimated = this.backlog().filter((i) => i.points === null);
    for (const item of unestimated.slice(0, 4)) {
      this.clock.advance(this.rng.int(1, 3) * MINUTE_MS);
      await this.estimate(item, this.rng.pick(this.people));
    }
  }

  private backlog(): SItem[] {
    return this.items.filter((i) => i.sprint === null && i.col === 'todo' && i.type !== 'epic');
  }

  private async estimate(item: SItem, who: Person): Promise<void> {
    const points = this.samplePoints(item.type as WorkType);
    await this.updateItem(who, item, { points });
    item.points = points;
  }

  private async updateItem(
    who: Person,
    item: SItem,
    changes: Record<string, unknown>,
  ): Promise<void> {
    await this.run(who, 'item.update', {
      itemId: item.id,
      expectedVersion: await this.itemVersion(item.id),
      changes,
    });
  }

  private async moveItem(who: Person, item: SItem, col: Col): Promise<void> {
    await this.run(who, 'item.move', {
      itemId: item.id,
      expectedVersion: await this.itemVersion(item.id),
      columnId: this.cols[col],
    });
    item.col = col;
  }

  private async setSprint(who: Person, item: SItem, sprint: SSprint | null): Promise<void> {
    await this.run(who, 'item.setSprint', {
      itemId: item.id,
      expectedVersion: await this.itemVersion(item.id),
      sprintId: sprint?.id ?? null,
    });
    item.sprint = sprint;
  }

  private async assign(item: SItem, to: Person): Promise<void> {
    await this.run(this.owner, 'item.assign', {
      itemId: item.id,
      expectedVersion: await this.itemVersion(item.id),
      assigneeId: to.id,
    });
    item.assignee = to;
  }

  /** The person with the fewest items in the sprint; ties are broken by the generator. */
  private leastLoaded(sprint: SSprint): Person {
    const load = (p: Person): number =>
      this.items.filter((i) => i.sprint?.id === sprint.id && i.assignee?.id === p.id).length;
    const min = Math.min(...this.people.map(load));
    return this.rng.pick(this.people.filter((p) => load(p) === min));
  }

  private async comment(item: SItem, who: Person): Promise<void> {
    await this.run(who, 'comment.add', { itemId: item.id, body: this.rng.pick(COMMENTS) });
  }

  // ------------------------------------------------------------------------------------------
  // Sprint planning, days, closing
  // ------------------------------------------------------------------------------------------

  private async plan(sprint: SSprint): Promise<void> {
    const carried = this.inSprint(sprint);
    let points = carried.reduce((sum, i) => sum + (i.points ?? 0), 0);
    const target = this.rng.int(22, 31);
    for (const item of this.backlog()) {
      if (points >= target) break;
      this.clock.advance(this.rng.int(1, 3) * MINUTE_MS);
      if (item.points === null) await this.estimate(item, this.owner);
      await this.setSprint(this.owner, item, sprint);
      points += item.points ?? 0;
    }
    for (const item of this.inSprint(sprint)) {
      if (item.assignee !== null || item.col === 'done') continue;
      this.clock.advance(MINUTE_MS);
      await this.assign(item, this.leastLoaded(sprint));
    }
    // Carried blockers are looked at on the first day.
    for (const item of carried) if (item.blockedUntil !== null) item.blockedUntil = 0;
  }

  private inSprint(sprint: SSprint): SItem[] {
    return this.items.filter((i) => i.sprint?.id === sprint.id);
  }

  private actorFor(item: SItem): Person {
    return item.assignee ?? this.owner;
  }

  private async toReview(item: SItem): Promise<void> {
    const who = this.actorFor(item);
    if (this.rng.chance(0.7)) {
      const row = await this.db.query<{ criteria: { id: string; done: boolean }[] }>(
        'SELECT criteria FROM items WHERE id = $1',
        [item.id],
      );
      for (const c of must(row.rows[0], 'item row').criteria) {
        if (c.done) continue;
        this.clock.advance(MINUTE_MS);
        await this.run(who, 'item.toggleCriterion', {
          itemId: item.id,
          expectedVersion: await this.itemVersion(item.id),
          criterionId: c.id,
          done: true,
        });
      }
    }
    await this.moveItem(who, item, 'review');
  }

  private async day(sprint: SSprint, k: number, di: number, limit: number): Promise<void> {
    const dayMs = parseDay(sprint.start) + must(WORKING_OFFSETS[di], 'offset') * DAY_MS;
    if (dayMs + 9 * HOUR_MS + 30 * MINUTE_MS > limit) return; // the real time has not got here yet
    this.setClockAtLeast(dayMs + 9 * HOUR_MS + 30 * MINUTE_MS);
    const lastDay = di === WORKING_OFFSETS.length - 1;
    const active = k === COMPLETED_SPRINTS;
    const act = (fn: () => Promise<void>): Promise<boolean> => this.act(limit, fn);

    // Blockers that clear today.
    for (const item of this.inSprint(sprint)) {
      if (item.blockedUntil === null || item.blockedUntil > di) continue;
      if (!(await act(() => this.updateItem(this.actorFor(item), item, { blockedReason: null })))) {
        return;
      }
      item.blockedUntil = null;
    }
    // Review to done, by someone other than the assignee.
    for (const item of this.inSprint(sprint).filter((i) => i.col === 'review')) {
      if (item.blockedUntil !== null || !this.rng.chance(lastDay ? 0.8 : 0.5 + 0.03 * di)) continue;
      const reviewer = this.rng.pick(this.people.filter((p) => p.id !== item.assignee?.id));
      if (!(await act(() => this.moveItem(reviewer, item, 'done')))) return;
      if (this.rng.chance(0.1) && !(await act(() => this.comment(item, reviewer)))) return;
    }
    // In progress to review.
    for (const item of this.inSprint(sprint).filter((i) => i.col === 'prog')) {
      if (item.blockedUntil !== null || !this.rng.chance(0.32)) continue;
      if (!(await act(() => this.toReview(item)))) return;
    }
    // To do to in progress, two at a time per person.
    if (di <= 7) {
      for (const item of this.inSprint(sprint).filter((i) => i.col === 'todo')) {
        const who = item.assignee;
        if (who === null || !this.rng.chance(0.3 + 0.05 * di)) continue;
        const busy = this.items.filter(
          (i) => i.assignee?.id === who.id && (i.col === 'prog' || i.col === 'review'),
        ).length;
        if (busy >= 2) continue;
        if (!(await act(() => this.moveItem(who, item, 'prog')))) return;
      }
    }
    // New blockers, and the odd re-estimate.
    for (const item of this.inSprint(sprint).filter((i) => i.col === 'prog')) {
      if (item.blockedUntil === null && !lastDay && this.rng.chance(0.035)) {
        const reason = this.rng.pick(BLOCKED_REASONS);
        const blocked = await act(() =>
          this.updateItem(this.actorFor(item), item, { blockedReason: reason }),
        );
        if (!blocked) return;
        item.blockedUntil = this.rng.chance(0.25)
          ? Number.POSITIVE_INFINITY
          : di + this.rng.int(1, 2);
      } else if (item.points !== null && item.blockedUntil === null && this.rng.chance(0.03)) {
        const points = this.samplePoints(item.type as WorkType);
        if (points === item.points) continue;
        if (!(await act(() => this.updateItem(this.actorFor(item), item, { points })))) return;
        item.points = points;
      }
    }
    // Scope changes: something added after the start, now and then something taken out.
    if (di >= 1 && di <= 6 && ((active && di === 2) || this.rng.chance(0.12))) {
      const done = await act(async () => {
        const who = this.rng.pick(this.people);
        if (this.rng.chance(0.5)) {
          // An unplanned bug straight into the sprint.
          await this.createItem(this.owner, this.takeFromPool('bug'), {
            sprint,
            assignee: who,
            estimated: true,
          });
          return;
        }
        const candidate = this.backlog().find((i) => i.points !== null);
        if (candidate === undefined) return;
        await this.setSprint(this.owner, candidate, sprint);
        await this.assign(candidate, who);
      });
      if (!done) return;
    }
    if (di >= 2 && di <= 7 && this.rng.chance(0.05)) {
      const removable = this.inSprint(sprint).filter((i) => i.col === 'todo');
      if (removable.length > 0) {
        const item = this.rng.pick(removable);
        if (!(await act(() => this.setSprint(this.owner, item, null)))) return;
      }
    }
    // Refinement on the Thursday of the first week, the next sprint on the Friday.
    // The active sprint leaves a backlog of about twenty unstarted items behind.
    const wanted = active ? Math.max(8, 22 - this.backlog().length) : 8;
    if (di === 3 && !(await act(() => this.refine(wanted)))) return;
    if (di === 4) {
      const created = await act(async () => {
        this.sprints.push(await this.createSprint(k + 1));
      });
      if (!created) return;
    }
  }

  private async close(sprint: SSprint, k: number): Promise<void> {
    this.setClockAtLeast(parseDay(sprint.start) + 11 * DAY_MS + 16 * HOUR_MS + 30 * MINUTE_MS);
    const next = must(this.sprints[k + 1], 'next sprint');
    const unfinished = this.inSprint(sprint).filter((i) => i.col !== 'done');
    const toBacklog = unfinished.filter(() => this.rng.chance(0.25));
    for (const item of toBacklog) {
      this.clock.advance(MINUTE_MS);
      if (item.blockedUntil !== null) {
        await this.updateItem(this.actorFor(item), item, { blockedReason: null });
        item.blockedUntil = null;
      }
      if (item.col !== 'todo') await this.moveItem(this.actorFor(item), item, 'todo');
    }
    this.clock.advance(5 * MINUTE_MS);
    await this.run(this.owner, 'sprint.complete', {
      sprintId: sprint.id,
      expectedVersion: await this.sprintVersion(sprint.id),
      ...(toBacklog.length === 0
        ? {}
        : { carryOver: toBacklog.map((i) => ({ itemId: i.id, to: 'backlog' })) }),
      defaultCarryOver: 'next_sprint',
    });
    for (const item of unfinished) item.sprint = toBacklog.includes(item) ? null : next;
  }

  // ------------------------------------------------------------------------------------------
  // Links
  // ------------------------------------------------------------------------------------------

  /** At "now" one In Progress item of the active sprint is blocked, and stays so. */
  private async standingBlocker(sprint: SSprint): Promise<void> {
    const limit = this.timeline.nowMs - 2 * MINUTE_MS;
    let item = this.inSprint(sprint).find(
      (i) => i.col === 'prog' && i.blockedUntil === null && i.assignee !== null,
    );
    if (item === undefined) {
      const todo = this.inSprint(sprint).find(
        (i) => i.col === 'todo' && i.blockedUntil === null && i.assignee !== null,
      );
      if (todo === undefined) return;
      if (!(await this.act(limit, () => this.moveItem(this.actorFor(todo), todo, 'prog')))) return;
      item = todo;
    }
    const target = item;
    const reason = this.rng.pick(BLOCKED_REASONS);
    const done = await this.act(limit, () =>
      this.updateItem(this.actorFor(target), target, { blockedReason: reason }),
    );
    if (done) target.blockedUntil = Number.POSITIVE_INFINITY;
  }

  private async link(): Promise<void> {
    this.clock.advance(2 * MINUTE_MS);
    const backlog = this.backlog();
    const pairs: { from: SItem; to: SItem; type: 'blocks' | 'relates' | 'duplicates' }[] = [];
    const sameEpic = (list: SItem[]): [SItem, SItem] | null => {
      for (const x of this.rng.shuffle(list)) {
        const y = list.find((o) => o.id !== x.id && o.epic === x.epic);
        if (y !== undefined) return [x, y];
      }
      return null;
    };
    // `blocks` only between unstarted items, so no item of the sprints is held up by a link.
    for (let i = 0; i < 4; i += 1) {
      const rest = backlog.filter((b) => !pairs.some((p) => p.from === b || p.to === b));
      const pair = sameEpic(rest);
      if (pair !== null) pairs.push({ from: pair[0], to: pair[1], type: 'blocks' });
    }
    for (let i = 0; i < 3; i += 1) {
      const pair = sameEpic(this.items.filter((it) => it.type !== 'task' && it.type !== 'epic'));
      if (pair !== null) pairs.push({ from: pair[0], to: pair[1], type: 'relates' });
    }
    // A standing blocker: an open item of the active sprint blocks a backlog item.
    const open = this.items.filter(
      (i) => i.sprint?.id === this.sprints[COMPLETED_SPRINTS]?.id && i.col !== 'done',
    );
    const from = open.find((i) => i.blockedUntil !== null) ?? open[0];
    const to = backlog.find((b) => !pairs.some((p) => p.from === b || p.to === b));
    if (from !== undefined && to !== undefined) pairs.push({ from, to, type: 'blocks' });
    const bugs = backlog.filter((b) => b.type === 'bug');
    const dup = sameEpic(bugs.length >= 2 ? bugs : backlog);
    if (dup !== null) pairs.push({ from: dup[0], to: dup[1], type: 'duplicates' });
    for (const p of pairs) {
      this.clock.advance(MINUTE_MS);
      // A refused link (a repeated pair) is simply not made.
      await this.tryRun(this.rng.pick(this.people), 'item.link', {
        fromItemId: p.from.id,
        toItemId: p.to.id,
        type: p.type,
      });
    }
  }
}

/** The settings key that says a run finished: written last, so a board without it is half built. */
export const seedMarkerKey = (boardKey: string): string => `demo_seed:${boardKey}`;

// Exact names, not a prefix: a real user called demo-manager is a real user (P2-17 carry-over).
const DEMO_USERNAMES: ReadonlySet<string> = new Set(DEMO_PEOPLE.map((p) => p.username));
// ...and only once an earlier run left its marker: before that, a user with a demo name could be a
// real person who chose it, so they count as real (and are never adopted or promoted).
const isDemoUser = (username: string, seededBefore: boolean): boolean =>
  seededBefore && DEMO_USERNAMES.has(username);

/**
 * The checks before anything is written. The demo users have a password that the person running the
 * seed chose (or one printed to them), but they are still accounts on the instance: they must not
 * land on a real one, and seeding an empty instance must not close first-run setup without an Admin.
 * `force` skips the first two; the no-Admin refusal has no override.
 */
async function checkSafety(pool: Pool, options: SeedOptions): Promise<Result<void>> {
  const refuse = (message: string): Result<void> => err(commandError('forbidden', message));
  const humans = (
    await pool.query<{ username: string; admin: boolean }>(
      "SELECT username, role = 'admin' AS admin FROM users WHERE kind = 'human' AND is_active",
    )
  ).rows;
  const seededBefore =
    (await pool.query("SELECT 1 FROM instance_settings WHERE key LIKE 'demo\\_seed:%' LIMIT 1"))
      .rows.length > 0;
  const real = humans.filter((u) => !isDemoUser(u.username, seededBefore));
  if (options.force !== true) {
    if (options.production === true) {
      return refuse(
        'Refusing to seed demo data when NODE_ENV is production. Use --force only if you are sure.',
      );
    }
    if (real.length > 0) {
      return refuse(
        'Refusing to seed demo data: this instance has real users. The demo accounts are logins ' +
          'with a known password. Use --force only if you are sure.',
      );
    }
    if (options.ownerAdmin === true && real.some((u) => u.admin)) {
      return refuse('Refusing --owner-admin: the instance already has an Admin.');
    }
  } else if (options.ownerAdmin === true && real.some((u) => u.admin)) {
    // --force overrides the Admin rule as well, but the person asked for it: warn on the way out.
    options.log?.('Warning: --force: the demo Owner becomes a second instance Admin.');
  }
  const admins = humans.filter((u) => u.admin).length;
  if (admins === 0 && options.ownerAdmin !== true) {
    return refuse(
      'This instance has no Admin yet. Seeding it without --owner-admin would close first-run ' +
        'setup and leave nobody able to administer it. Add --owner-admin, or run setup first.',
    );
  }
  return ok(undefined);
}

/**
 * Key of the advisory lock that serializes demo seeds on one instance (two runs at once, such as
 * dev.ts and a manual `seed:demo`). It is an advisory lock taken with `pg_advisory_xact_lock` on a
 * dedicated connection that holds no other lock; the seed's own transactions run on pool
 * connections and never wait for anything that waits for this lock, so no cycle is possible. It is
 * held until the run has written its marker, so a run that waited sees the users and the marker of
 * the first one (and adopts the users, or no-ops on the same key).
 *
 * The connection is a short-lived `pg.Client` built from the pool's own connection settings, not a
 * pool connection, so any number of concurrent seeds on a small pool cannot starve each other.
 */
export const SEED_LOCK_KEY = 7_265_780_001;

/** How long a seed waits for another seed to finish before it gives up (10 minutes). */
export const SEED_LOCK_TIMEOUT_MS = 600_000;

/** Takes the seed lock on its own connection, runs `body`, and always ends the connection. */
async function withSeedLock(
  pool: Pool,
  lockTimeoutMs: number,
  body: () => Promise<Result<SeedSummary>>,
): Promise<Result<SeedSummary>> {
  const { host, port, user, password, database, ssl, connectionString } = pool.options;
  const client = new pg.Client({ host, port, user, password, database, ssl, connectionString });
  client.on('error', () => undefined);
  try {
    await client.connect();
    await client.query('BEGIN');
    // The lock lives as long as this idle transaction: no server-side idle timeout may end it, and
    // the wait for another seed is bounded. SET LOCAL ends with the transaction.
    await client.query('SET LOCAL idle_in_transaction_session_timeout = 0');
    await client.query(`SET LOCAL lock_timeout = ${Math.max(1, Math.floor(lockTimeoutMs))}`);
    try {
      await client.query('SELECT pg_advisory_xact_lock($1)', [SEED_LOCK_KEY]);
    } catch (e) {
      if ((e as { code?: string }).code === '55P03') {
        return err(
          commandError(
            'invalid_state',
            'Another demo seed has been running for too long. Try again when it has finished.',
          ),
        );
      }
      throw e;
    }
    await client.query('SET LOCAL lock_timeout = 0');
    return await body();
  } finally {
    // The lock goes with the transaction or the session. The client is never reused.
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}

/** Seeds one demo board, or does nothing when a finished seed for the key exists (REQ-CMD-13#2). */
export async function seedDemo(pool: Pool, options: SeedOptions): Promise<Result<SeedSummary>> {
  return withSeedLock(pool, options.lockTimeoutMs ?? SEED_LOCK_TIMEOUT_MS, () =>
    seedDemoLocked(pool, options),
  );
}

async function seedDemoLocked(pool: Pool, options: SeedOptions): Promise<Result<SeedSummary>> {
  const anchor = options.anchor ?? DEFAULT_ANCHOR;
  const bad = validateAnchor(anchor);
  if (bad !== null) {
    return err(
      commandError('validation_failed', bad, { fields: [{ path: 'anchor', message: bad }] }),
    );
  }
  const password = validatePassword(options.password);
  if (!password.ok) return password;
  const base = {
    boardKey: options.boardKey,
    seed: options.seed,
    anchor,
    owner: { username: must(DEMO_PEOPLE[0], 'owner').username, password: options.password },
    commands: 0,
    now: '',
    usersCreated: 0,
  };
  const skipped = async (why: 'exists' | 'has_users'): Promise<Result<SeedSummary>> =>
    ok(await summarize(pool, { ...base, created: false, skipped: why }));
  const marked = async (): Promise<boolean> =>
    (
      await pool.query('SELECT 1 FROM instance_settings WHERE key = $1', [
        seedMarkerKey(options.boardKey),
      ])
    ).rows.length > 0;
  const boardExists = async (): Promise<boolean> =>
    (await pool.query('SELECT 1 FROM boards WHERE key = $1', [options.boardKey])).rows.length > 0;

  if (await boardExists()) {
    if (await marked()) return skipped('exists');
    return err(
      commandError(
        'invalid_state',
        `Board ${options.boardKey} exists but an earlier seed run did not finish, so it holds partial data. ` +
          'Use another --board-key, or recreate the database.',
      ),
    );
  }
  if (options.onlyIfEmpty === true) {
    const any = await pool.query("SELECT 1 FROM users WHERE kind = 'human' LIMIT 1");
    if (any.rows.length > 0) return skipped('has_users');
  }
  const safe = await checkSafety(pool, options);
  if (!safe.ok) return safe;

  const seeder = new DemoSeeder(pool, options, anchor);
  try {
    await seeder.seed();
  } catch (e) {
    // A run that lost a race for the same key leaves that board to the winner.
    if (seeder.sawKeyTaken && (await boardExists())) {
      return err(
        commandError(
          'invalid_state',
          `Board ${options.boardKey} is being seeded by another run. Try again when it has finished.`,
        ),
      );
    }
    throw e;
  }
  await pool.query(
    `INSERT INTO instance_settings (key, value, created_at, updated_at)
     VALUES ($1, $2::jsonb, $3, $3) ON CONFLICT (key) DO NOTHING`,
    [
      seedMarkerKey(options.boardKey),
      JSON.stringify({ seed: String(options.seed), anchor, commands: seeder.commandCount }),
      seeder.nowIso(),
    ],
  );
  return ok(
    await summarize(pool, {
      ...base,
      created: true,
      commands: seeder.commandCount,
      now: seeder.nowIso(),
      usersCreated: seeder.usersCreated,
    }),
  );
}

async function summarize(
  pool: Pool,
  base: Pick<
    SeedSummary,
    | 'boardKey'
    | 'seed'
    | 'anchor'
    | 'owner'
    | 'created'
    | 'skipped'
    | 'commands'
    | 'now'
    | 'usersCreated'
  >,
): Promise<SeedSummary> {
  const one = async <T extends object>(sql: string): Promise<T> =>
    must((await pool.query<T & Record<string, unknown>>(sql, [base.boardKey])).rows[0], 'summary');
  const sprints = await one<{ completed: number; active: number; planned: number }>(
    `SELECT count(*) FILTER (WHERE s.state = 'completed')::int AS completed,
            count(*) FILTER (WHERE s.state = 'active')::int AS active,
            count(*) FILTER (WHERE s.state = 'planned')::int AS planned
       FROM sprints s JOIN boards b ON b.id = s.board_id WHERE b.key = $1`,
  );
  const items = await one<{ total: number; epics: number; backlog: number }>(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE i.type = 'epic')::int AS epics,
            count(*) FILTER (WHERE i.type <> 'epic' AND i.sprint_id IS NULL
                               AND i.done_at IS NULL)::int AS backlog
       FROM items i JOIN boards b ON b.id = i.board_id WHERE b.key = $1`,
  );
  const members = await one<{ n: number }>(
    `SELECT count(*)::int AS n FROM board_members m JOIN boards b ON b.id = m.board_id
       JOIN users u ON u.id = m.user_id
      WHERE b.key = $1 AND u.kind = 'human' AND m.removed_at IS NULL`,
  );
  const events = await one<{ n: number }>(
    'SELECT count(*)::int AS n FROM events e JOIN boards b ON b.id = e.board_id WHERE b.key = $1',
  );
  return { ...base, members: members.n, sprints, items, events: events.n };
}
