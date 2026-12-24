import type { z } from 'zod';
import type { AutonomyActionType } from '../../shared/autonomy.js';
import type { Clock } from '../../shared/clock.js';
import type { CommandError, ErrorCode } from '../../shared/errors.js';
import type { Result } from '../../shared/result.js';
import type { NewAudit } from '../audit/audit.js';
import type { LockedUser } from '../auth/users.js';
import type { Pool } from '../db/pool.js';
import type { Tx } from '../db/tx.js';
import type { AnsonServices } from './anson-actor.js';
import type { UserRequestMessage } from './request-message.js';

/** Board roles, lowest first in `ROLE_ORDER` (permissions.ts). */
export type BoardRoleName = 'owner' | 'member' | 'viewer';

export interface AnsonTrigger {
  type: 'request' | 'schedule' | 'event';
  ref: string;
}

/** Who runs a command (design 4.1). `instanceRole` is the caller's claim; the pipeline reads the
 * role from the database under a lock and ignores a stale claim. */
export type Actor =
  | { type: 'user'; userId: string; instanceRole: 'admin' | 'user' }
  | { type: 'system'; job: string }
  | {
      type: 'anson';
      runId: string;
      trigger: AnsonTrigger;
      reason?: string;
      /** The user's own latest chat message. Only `requestMessageFromStoredUserMessage` makes one
       * (branded type), so tool-result text, board content and model output cannot be typed in
       * (design 7.6). */
      requestMessage?: UserRequestMessage;
      /** The model's `confirmsUserRequest` argument of this one call: a quote it claims comes from
       * `requestMessage.text`. The tool layer moves it out of the tool arguments into the actor of
       * the call; `approval.ts` checks it (design 7.6) and a failure only means a proposal. */
      confirmsUserRequest?: string;
    };

/** Where a call puts the items, for the approval quote (design 7.6): the quote must name it, and
 * only by one of these names. */
export interface ApprovalDestination {
  /** Every name the destination answers to: a column's name, or a person's display name, username
   * and `@username`. Compared after normalization, whole. */
  names: readonly string[];
  /** The names of everything else the call could have meant (the board's other columns, its other
   * members): a name that is also one of these is ambiguous and never confirms. */
  others: readonly string[];
  /** The person, when the destination is one: "me" is a name of them for the requester only. */
  userId?: string;
}

/** The verbs a quote may use to approve a call (design 7.6); `approval.ts` keeps the table that
 * says which of them each action type takes and their past forms. */
export type ApprovalKeyword =
  | 'archive'
  | 'remove'
  | 'close'
  | 'assign'
  | 'reassign'
  | 'give'
  | 'hand'
  | 'start'
  | 'commit'
  | 'begin'
  | 'add'
  | 'drop'
  | 'move'
  | 'include'
  | 'estimate'
  | 'resize'
  | 'complete';

/** What a command's call targets, for the approval quote (design 7.6): the keys of the items it
 * changes (and where it puts them, when it moves or assigns), or the name of the sprint it acts
 * on, and the `keywords` that mean this command (a keyword of the action type that is not listed
 * here, such as "move" for a change of points, cannot approve the call). A call with no
 * `destination` cannot be approved by a clause that names one, and a call with one cannot be
 * approved by a clause that names none. `null` from `approvalTarget` means no quote can approve the
 * call (creates, clearing an assignee, a change of sprint, an unarchive, and every command that
 * does not declare a target). */
export type ApprovalTarget =
  | {
      kind: 'items';
      keys: readonly string[];
      keywords: readonly ApprovalKeyword[];
      destination?: ApprovalDestination;
    }
  | { kind: 'sprint'; name: string; keywords: readonly ApprovalKeyword[] };

export interface OnBehalfOf {
  approvedBy: string;
  proposalId: string;
}

export interface CommandContext {
  actor: Actor;
  /** The board's key. Ignored by `new_board` commands (pass an empty string). */
  boardKey: string;
  clock: Clock;
  requestId: string;
  pool: Pool;
  onBehalfOf?: OnBehalfOf;
  /** Receives unexpected exceptions (already turned into `internal`). The caller redacts and logs. */
  logError?: (error: unknown) => void;
  /** Replaces the write limiter, the proposal store or the approval check for an Anson caller
   * (tests; P3-15 and P3-16 fill the last two). Defaults are in `anson-actor.ts`. */
  anson?: AnsonServices;
}

/** The caller's standing on the board, loaded by `loadBoardContext` (the only reader of membership). */
export interface BoardContext {
  id: string;
  key: string;
  version: number;
  archived: boolean;
  ansonPaused: boolean;
  /** Effective role: an instance Admin acts as Owner, the system actor as Owner. */
  role: BoardRoleName;
  /** The caller's own membership row (null for a non-member Admin and for the system actor). */
  membershipRole: BoardRoleName | null;
  isAdmin: boolean;
}

/** What the pipeline hands to `load` and `run` of a board command. Inside the transaction, with the
 * board lock held. */
export interface RunContext extends CommandContext {
  board: BoardContext;
  commandId: string;
  /** `clock.now()`, read once: every event of the command carries this time. */
  now: Date;
  /** The acting user's id: the user, or Anson's id. Null for the system actor. */
  actorUserId: string | null;
  /** The users locked for this command (actor, approver and `lockUserIds`), keyed by id. An id
   * with no row is absent: check `kind` and `isActive` before using a target user. */
  users: ReadonlyMap<string, LockedUser>;
  /** Every user id the pipeline locked for this command, including ids with no row (those are
   * absent from `users`). `applyParsed` checks a child's `lockUserIds` against it. */
  lockedUserIds: ReadonlySet<string>;
  /** The approver's standing on this board on the approved path, otherwise null. */
  approver: BoardContext | null;
}

/** The context of a `new_board` command (`board.create`): there is no board yet. */
export interface NewBoardRunContext extends CommandContext {
  commandId: string;
  users: ReadonlyMap<string, LockedUser>;
  now: Date;
  actorUserId: string;
}

export const EVENT_ENTITY_TYPES = [
  'item',
  'sprint',
  'comment',
  'board',
  'column',
  'member',
  'proposal',
  'retro',
  'chart',
  'report',
  'style_guide',
  'memory',
  'notice',
  'budget',
] as const;
export type EventEntityType = (typeof EVENT_ENTITY_TYPES)[number];

/** `{before, after, snap?, extra?}` (design 4.4). Retro events carry only ids and counts. */
export interface EventPayload {
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  snap?: Record<string, unknown>;
  extra?: Record<string, unknown>;
}

/** An event a command asks the pipeline to write. Actor, trigger, reason, run id, command id,
 * approver and time come from the context, never from the command. */
export interface NewEvent {
  /** Only for `new_board` commands (required there). Board commands leave it out. */
  boardId?: string;
  entityType: EventEntityType;
  entityId?: string | null;
  /** The row must exist when the event is inserted (composite foreign key). */
  itemId?: string | null;
  /** The row must exist when the event is inserted (composite foreign key). */
  sprintId?: string | null;
  entityVersion?: number | null;
  /** 1 to 64 characters, for example `item.created`. */
  type: string;
  undoable: boolean;
  undoOf?: number | null;
  payload?: EventPayload;
}

/** A live notification with no event row (`retro.addItem`). The pipeline adds `boardId`. */
export type BoardNotification = Record<string, string | number | boolean | null>;

/** A control message on the `anson_control` channel (design 4.5): the user whose live streams
 * must close at once, and the board when only that board's streams are meant. Ids only. */
export interface ControlNotification {
  userId: string;
  boardId?: string;
}

export interface CommandRun<O> {
  value: O;
  events: NewEvent[];
  /** One audit row, or several when `mergeRuns` joined the audit rows of child commands. */
  audit?: NewAudit | readonly NewAudit[];
  notifications?: BoardNotification[];
  /** Sent on `anson_control` in the command's transaction (so only on commit). */
  control?: ControlNotification[];
}

/** One version comparison: `current` is sent to the client on a conflict. */
export interface VersionCheck {
  expected: number;
  actual: number;
  current: unknown;
}

/** What `versionOf` returns: one check, several (a command that depends on more than one row, such
 * as an accepted proposal), or null to skip. */
export type VersionChecks = VersionCheck | readonly VersionCheck[] | null;

/** Constraint name to the error code it means for this command. Only listed constraints become a
 * Result; any other unique, foreign key or check violation is a bug and returns `internal`. The
 * constraint name never reaches the client. */
export type ConstraintErrors = Readonly<Record<string, ErrorCode>>;

export type CommandOutcome<T> =
  { status: 'applied'; value: T; eventIds: number[] } | { status: 'proposed'; proposalId: string };

export type SystemMode = 'never' | 'allowed' | 'only';

interface CommandDefBase<I, S> {
  /** `area.verb`, for example `item.create`. */
  name: string;
  /** Strict Zod schema (REQ-CMD-02). Anson's `reason` is not part of it. */
  input: z.ZodType<I>;
  /** `ansonAllowed`: default false. True only for the allow-list of design 4.3. */
  ansonAllowed?: boolean;
  /** May be stored in a proposal created by `system` (design 4.1). */
  proposable?: boolean;
  /** `never` (default): the system actor is refused. `allowed`: users and system. `only`: system only. */
  systemMode?: SystemMode;
  /** Autonomy action types for the check of design 8.2. Required for an `ansonAllowed` command
   * (the registry refuses one without it); the list a call returns must never be empty for Anson. */
  actionTypes?(input: I, state: S): AutonomyActionType[];
  /** What the call targets, for the approval quote of design 7.6 (item keys or a sprint name).
   * Absent or null: no quote can approve the call. */
  approvalTarget?(input: I, state: S): ApprovalTarget | null;
  /** Other users the command touches (a member, an assignee, a facilitator). The pipeline locks
   * them in its one ascending `lockUsers` call with the actor and approver, so the lock order
   * holds; read them from `ctx.users`. Never call `lockUsers` yourself. */
  lockUserIds?(input: I): string[];
  /** Like `lockUserIds`, for a command whose users are named by stored rows (`undo.*` reads them
   * from events). Called by the pipeline inside the transaction, after the board lock and before
   * the users are locked; `boardId` is the locked board. Read immutable rows only. */
  lockUserIdsFrom?(tx: Tx, boardId: string, input: I): Promise<string[]>;
  /** Constraints this command expects to hit, on top of `DEFAULT_CONSTRAINT_ERRORS`. */
  constraintErrors?: ConstraintErrors;
}

/** A command on an existing board. */
export interface BoardCommandDef<I, O, S> extends CommandDefBase<I, S> {
  minRole: BoardRoleName;
  /** Only an instance Admin may call it (`board.restore`). */
  requiresAdmin?: boolean;
  /** Runs on an archived board. Requires `requiresAdmin` (design 4.2: only `board.restore`). */
  allowsArchivedBoard?: boolean;
  /** SELECT ... FOR UPDATE of the target rows (sprint first, then item ids sorted). Return an error
   * Result (`not_found` for a row of another board) to stop. Default: no state. */
  load?(tx: Tx, ctx: RunContext, input: I): Promise<Result<S>>;
  /** Compares the version in the client's input with the locked row. Required: a command with no
   * `expectedVersion` (a create, a no-op) declares `versionOf: null` on purpose, so a forgotten
   * conflict check does not compile. Return null from the function to skip for one input. */
  versionOf: ((input: I, state: S) => VersionChecks) | null;
  run(tx: Tx, ctx: RunContext, input: I, state: S): Promise<Result<CommandRun<O>>>;
}

/** A command that creates a board (`board.create`): signed-in users only, no board context. The
 * pipeline locks the acting user first; `run` inserts the board and must call `lockBoard` right
 * after, before any other write (lock order: users, then the new board). */
export interface NewBoardCommandDef<I, O> extends CommandDefBase<I, undefined> {
  run(tx: Tx, ctx: NewBoardRunContext, input: I): Promise<Result<CommandRun<O>>>;
}

/** The type-erased definition the registry and pipeline use. Build it with `defineCommand`. */
export interface AnyCommandDef {
  name: string;
  scope: 'board' | 'new_board';
  input: z.ZodType<unknown>;
  minRole: BoardRoleName;
  ansonAllowed: boolean;
  proposable: boolean;
  systemMode: SystemMode;
  requiresAdmin: boolean;
  allowsArchivedBoard: boolean;
  actionTypes(input: unknown, state: unknown): AutonomyActionType[];
  /** True when the definition declared `actionTypes`. An `ansonAllowed` command must. */
  declaresActionTypes: boolean;
  /** What the call targets, for the approval quote; null when no quote can approve it. */
  approvalTarget(input: unknown, state: unknown): ApprovalTarget | null;
  load(tx: Tx, ctx: RunContext, input: unknown): Promise<Result<unknown>>;
  /** False when the definition declared `versionOf: null`. */
  versioned: boolean;
  versionOf(input: unknown, state: unknown): VersionChecks;
  lockUserIds(input: unknown): string[];
  lockUserIdsFrom(tx: Tx, boardId: string, input: unknown): Promise<string[]>;
  constraintErrors: ConstraintErrors;
  run(
    tx: Tx,
    ctx: RunContext | NewBoardRunContext,
    input: unknown,
    state: unknown,
  ): Promise<Result<CommandRun<unknown>>>;
}

export type CommandResult = Result<CommandOutcome<unknown>, CommandError>;
