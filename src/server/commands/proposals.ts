import { ANSON_USER_ID } from '../../shared/anson.js';
import { parseInput } from '../../shared/commands/common.js';
import {
  PROPOSAL_EXPIRY_DAYS,
  proposalAcceptInput,
  proposalCreateInput,
  proposalExpireInput,
  proposalRejectInput,
} from '../../shared/commands/proposals.js';
import { commandError } from '../../shared/errors.js';
import type { FieldError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import { afterProposalDecided } from '../anson/decided.js';
import type { Tx } from '../db/tx.js';
import type { CreatedProposal, ProposalCreator, ProposalRequest } from './anson-actor.js';
import { applyParsed, loadChecked } from './apply.js';
import { defineCommand } from './define.js';
import { mintOnBehalfOf } from './on-behalf-of.js';
import {
  changeValuesOf,
  chooseFields,
  computeConflict,
  keepOnly,
  planFields,
  withEdits,
} from './proposal-conflicts.js';
import { insertProposal, lastItemEventId, lockProposal, readProposal } from './proposal-store.js';
import type { ProposalRow } from './proposal-store.js';
import type {
  Actor,
  AnyCommandDef,
  FieldDiff,
  NewEvent,
  ProposalTarget,
  RunContext,
} from './types.js';

/**
 * Proposals (design 8.3, REQ-AUTO-06 to 09). The commands here are the whole write path of the
 * `proposals` table:
 *
 * - `proposalCreator` (Anson's `ask`, called by the pipeline) and `proposal.create` (system) store
 *   a pending proposal with the command, its input, a preview, the item's version and last event
 *   at that time, and mark older pending proposals of the same item and fields `superseded`.
 * - `proposal.accept` runs the stored command through the approved path. It is the only code that
 *   makes an `OnBehalfOf`.
 * - `proposal.reject` and `proposal.expire` close a pending proposal without running anything.
 *
 * State machine: only `pending` moves, to `accepted`, `rejected`, `expired` or `superseded`. Every
 * command takes the board lock (the pipeline), then the proposal row `FOR UPDATE` in `load`, and
 * refuses a row that is not pending, so a decided proposal is never reopened or decided twice, also
 * when an accept and a reject arrive together: the second one finds the row decided.
 */

export const PROPOSAL_EXPIRY_MS = PROPOSAL_EXPIRY_DAYS * 24 * 60 * 60 * 1000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

// ---------------------------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------------------------

const VERBS: Readonly<Record<string, string>> = {
  'item.update': 'Edit',
  'item.toggleCriterion': 'Tick or untick a criterion of',
  'item.assign': 'Assign',
  'item.move': 'Move',
  'item.rank': 'Reorder',
  'item.setSprint': 'Change the sprint of',
  'item.archive': 'Archive',
  'item.unarchive': 'Unarchive',
  'item.link': 'Link',
  'item.unlink': 'Unlink',
  'comment.add': 'Comment on',
  'comment.edit': 'Edit a comment on',
  'sprint.create': 'Create a sprint',
  'sprint.update': 'Edit a sprint',
  'sprint.setCapacity': 'Set capacity in a sprint',
  'sprint.start': 'Start a sprint',
  'sprint.complete': 'Complete a sprint',
};

/** The one-line summary of an Anson proposal, made by code from the command and its preview (the
 * model writes only the `reason`). 1 to 1000 characters. */
export function summarize(
  commandName: string,
  input: unknown,
  target: ProposalTarget | null,
  preview: readonly FieldDiff[],
): string {
  if (commandName === 'item.create' && isRecord(input)) {
    const type = typeof input.type === 'string' ? input.type : 'item';
    const title = typeof input.title === 'string' ? input.title : '';
    return `Create ${type}: ${title}`.slice(0, 1000);
  }
  // Memory text is data a person reads in the preview, never in the one-line summary: the summary
  // goes wherever proposals are listed, and a note could be mistaken for a sentence of Anson's.
  if (commandName === 'memory.remember' && isRecord(input)) {
    const kind = typeof input.kind === 'string' ? input.kind.replace(/_/g, ' ') : 'note';
    return `Remember a ${kind}`.slice(0, 1000);
  }
  if (commandName === 'memory.forget') return 'Forget a note from Anson memory';
  const verb = VERBS[commandName] ?? commandName;
  const fields = preview.map((d) => d.field).join(', ');
  return `${verb}${target === null ? '' : ` ${target.itemKey}`}${fields === '' ? '' : `: ${fields}`}`
    .trim()
    .slice(0, 1000);
}

// ---------------------------------------------------------------------------------------------
// Creating
// ---------------------------------------------------------------------------------------------

/** The `ProposalCreator` the pipeline uses for an Anson `ask` (design 4.2 step 2): the call has
 * been validated, permitted and version-checked and the board lock is held. */
export const proposalCreator: ProposalCreator = {
  async create(tx: Tx, request: ProposalRequest): Promise<Result<CreatedProposal>> {
    const { ctx, def, input, state } = request;
    const preview = def.preview(input, state);
    const target = def.proposalTarget(input, state);
    const reason = ctx.actor.reason ?? '';
    const stored = await insertProposal(tx, {
      boardId: ctx.board.id,
      proposedBy: 'anson',
      commandName: def.name,
      input,
      actionTypes: request.actionTypes,
      decidingActionType: request.decidingActionType,
      itemId: target?.itemId ?? null,
      baseVersion: target?.version ?? null,
      baseEventId: target === null ? null : await lastItemEventId(tx, ctx.board.id, target.itemId),
      summary: summarize(def.name, input, target, preview),
      reason,
      preview,
      triggerType: ctx.actor.trigger.type,
      triggerRef: ctx.actor.trigger.ref,
      runId: ctx.actor.runId,
      now: ctx.now,
    });
    return ok(stored);
  },
};

/** Candidate ids of users a stored input names, read leniently (the input may not be valid yet):
 * the stored command's own `lockUserIds`, UUID-shaped values only. */
function usersNamedBy(def: AnyCommandDef, candidates: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const candidate of candidates) {
    try {
      for (const id of def.lockUserIds(candidate))
        if (typeof id === 'string' && UUID.test(id)) out.push(id);
    } catch {
      // An input of the wrong shape names no user; the accept fails validation later.
    }
  }
  return out;
}

/**
 * `proposal.create` (system only, design 4.3): the style-guide flow and other jobs propose a
 * command that is marked `proposable`. The input is validated with the stored command's schema, its
 * target rows are loaded and version-checked, and the result is stored like an Anson proposal
 * (`proposed_by` 'system', the job name as trigger reference). The stored command must declare
 * action types: the first one is the deciding type.
 */
export const proposalCreate = defineCommand({
  name: 'proposal.create',
  input: proposalCreateInput,
  minRole: 'member',
  systemMode: 'only',
  versionOf: null,
  lockUserIdsFrom: (_tx, _boardId, input, registry) => {
    const stored = registry.get(input.commandName);
    return Promise.resolve(stored === undefined ? [] : usersNamedBy(stored, [input.input]));
  },
  async run(tx, ctx, input) {
    if (ctx.actor.type !== 'system') throw new Error('proposal.create is for the system actor');
    const stored = ctx.registry.get(input.commandName);
    if (stored === undefined || stored.scope !== 'board' || !stored.proposable) {
      return fieldError('commandName', 'is not a command that can be proposed');
    }
    const parsed = parseInput(stored.input, input.input);
    if (!parsed.ok) {
      const fields = (parsed.error.fields ?? []).map((f) => ({
        path: f.path === '' ? 'input' : `input.${f.path}`,
        message: f.message,
      }));
      return err(commandError('validation_failed', 'Invalid input.', { fields }));
    }
    const unlocked = stored.lockUserIds(parsed.value).filter((id) => !ctx.lockedUserIds.has(id));
    if (unlocked.length > 0) throw new Error(`${stored.name}: users were not locked`);
    const loaded = await loadChecked(tx, stored, parsed.value, ctx);
    if (!loaded.ok) return loaded;
    const actionTypes = stored.actionTypes(parsed.value, loaded.value);
    const [deciding] = actionTypes;
    if (deciding === undefined) {
      return fieldError('commandName', 'declares no action type, so it cannot be proposed');
    }
    const preview = stored.preview(parsed.value, loaded.value);
    const target = stored.proposalTarget(parsed.value, loaded.value);
    const created = await insertProposal(tx, {
      boardId: ctx.board.id,
      proposedBy: 'system',
      commandName: stored.name,
      input: parsed.value,
      actionTypes,
      decidingActionType: deciding,
      itemId: target?.itemId ?? null,
      baseVersion: target?.version ?? null,
      baseEventId: target === null ? null : await lastItemEventId(tx, ctx.board.id, target.itemId),
      summary: input.summary,
      reason: input.reason,
      preview,
      triggerType: 'schedule',
      triggerRef: ctx.actor.job,
      runId: null,
      now: ctx.now,
    });
    return ok({ value: { proposalId: created.proposalId }, events: created.events });
  },
});

function fieldError(path: string, message: string): Result<never> {
  const fields: FieldError[] = [{ path, message }];
  return err(commandError('validation_failed', 'Invalid input.', { fields }));
}

// ---------------------------------------------------------------------------------------------
// Deciding: the state machine
// ---------------------------------------------------------------------------------------------

interface ProposalState {
  row: ProposalRow;
}

/** Locks the proposal row and returns it when it belongs to this board and is pending. A proposal
 * of another board is `not_found`, like a missing id; one that is decided already is
 * `invalid_state`. The board lock is held (the pipeline took it first), so nothing else decides
 * this proposal meanwhile; the row lock covers a writer that skipped the board lock. */
async function loadPending(
  tx: Tx,
  boardId: string,
  proposalId: string,
): Promise<Result<ProposalState>> {
  const row = await lockProposal(tx, boardId, proposalId);
  if (row === null) return err(commandError('not_found', 'Proposal not found.'));
  if (row.status !== 'pending') {
    return err(
      commandError('invalid_state', `This proposal was ${row.status} already and cannot change.`),
    );
  }
  return ok({ row });
}

/** `status = 'pending'` in the statement: a second decision of the same row updates nothing. */
async function closeProposal(
  tx: Tx,
  row: ProposalRow,
  set: string,
  params: readonly unknown[],
): Promise<void> {
  const rows = await tx.query<{ id: string }>(
    `UPDATE proposals SET ${set}
      WHERE board_id = $1 AND id = $2 AND status = 'pending' RETURNING id`,
    [row.boardId, row.id, ...params],
  );
  if (rows.length !== 1) throw new Error('a pending proposal could not be decided');
}

const decisionEvent = (
  row: ProposalRow,
  status: 'accepted' | 'rejected' | 'expired',
  extra: Record<string, unknown> = {},
): NewEvent => ({
  entityType: 'proposal',
  entityId: row.id,
  type: `proposal.${status}`,
  undoable: false,
  payload: {
    before: { status: 'pending' },
    after: { status },
    extra: { command: row.commandName, ...extra },
  },
});

/** The actor that proposed it: the stored command runs as that actor (design 4.2). */
function proposerActor(row: ProposalRow): Extract<Actor, { type: 'anson' | 'system' }> {
  if (row.proposedBy === 'system') return { type: 'system', job: row.triggerRef };
  if (row.runId === null || row.triggerType === 'manual') {
    throw new Error('an Anson proposal needs a run and a trigger');
  }
  return {
    type: 'anson',
    runId: row.runId,
    trigger: { type: row.triggerType, ref: row.triggerRef },
    reason: row.reason,
  };
}

/**
 * `proposal.reject` (member): the proposal becomes `rejected` with the reason (up to 300
 * characters) kept in `decision.rejectReason`, and the stored command never runs. A decided
 * proposal is `invalid_state`, another board's `not_found`. The event holds no text.
 */
export const proposalReject = defineCommand({
  name: 'proposal.reject',
  input: proposalRejectInput,
  minRole: 'member',
  versionOf: null,
  load: (tx, ctx, input) => loadPending(tx, ctx.board.id, input.proposalId),
  async run(tx, ctx, input, { row }) {
    if (ctx.actorUserId === null) throw new Error('proposal.reject needs an acting user');
    const decision = { rejectReason: input.reason ?? null };
    await closeProposal(
      tx,
      row,
      `status = 'rejected', decided_by = $3, decided_at = $4, decision = $5::jsonb, updated_at = $4`,
      [ctx.actorUserId, ctx.now, JSON.stringify(decision)],
    );
    // A rejection counts in the approval record of its action type (design 8.5).
    await afterProposalDecided(tx, {
      boardId: ctx.board.id,
      now: ctx.now,
      proposal: { ...row, status: 'rejected' },
    });
    return ok({
      value: { proposalId: row.id, status: 'rejected' as const },
      events: [decisionEvent(row, 'rejected', { hasReason: input.reason !== undefined })],
    });
  },
});

/**
 * `proposal.expire` (system only): a proposal that has been pending for 14 days becomes `expired`.
 * The age is read from the command's clock, so a test moves it. One that is younger, or decided,
 * is `invalid_state`.
 */
export const proposalExpire = defineCommand({
  name: 'proposal.expire',
  input: proposalExpireInput,
  minRole: 'member',
  systemMode: 'only',
  versionOf: null,
  load: (tx, ctx, input) => loadPending(tx, ctx.board.id, input.proposalId),
  async run(tx, ctx, _input, { row }) {
    if (ctx.now.getTime() - row.createdAt.getTime() < PROPOSAL_EXPIRY_MS) {
      return err(
        commandError('invalid_state', `A proposal expires after ${PROPOSAL_EXPIRY_DAYS} days.`),
      );
    }
    await closeProposal(tx, row, `status = 'expired', updated_at = $3`, [ctx.now]);
    return ok({
      value: { proposalId: row.id, status: 'expired' as const },
      events: [decisionEvent(row, 'expired')],
    });
  },
});

/**
 * `proposal.accept` (member): runs the stored command as its proposer (Anson, or the system) with
 * the accepting person as approver (design 4.2, "Approved-proposal path"), all in this
 * transaction. The proposal row was locked and found pending on this board by `load`, under the
 * board lock; only then is the `OnBehalfOf` made, here and nowhere else.
 *
 * - The stored input plus `edits` (limited to the keys the proposal already has) is validated with
 *   the stored command's schema; with `fields` only those change keys are kept.
 * - When the item moved on, the fields that changed since `base_event_id` are dropped, unless
 *   `overwrite`; with none left the accept is a `version_conflict` and nothing changes. The version
 *   check of the stored command is kept: for a command on an item it compares against the item's
 *   version read now (the person accepts the preview, the changed fields are dropped or
 *   overwritten on purpose), for others against the stored `expectedVersion` (a sprint or comment
 *   that changed since is a `version_conflict`, and `overwrite` skips that comparison).
 * - The conflict covers every change key of the stored input, not only the preview lines: a key
 *   that was a no-op when the proposal was made is still applied, so a later change to it by
 *   someone else is dropped like any other. Keys that belong together (`ChangeKeys.groups`) are
 *   applied whole or not at all.
 * - Skipped: the autonomy resolver, the pause, the run budget and the write limits. Kept:
 *   validation, the archived board, `ansonAllowed` (or `proposable` for the system), the approver's
 *   role against the stored command's `minRole`, and the version check.
 *
 * The proposal becomes `accepted` with the `final_input` that ran, the decision and the ids of the
 * stored command's events. A failure of the stored command (an error Result) rolls everything back
 * and the proposal stays pending.
 */
export const proposalAccept = defineCommand({
  name: 'proposal.accept',
  input: proposalAcceptInput,
  minRole: 'member',
  versionOf: null,
  async lockUserIdsFrom(tx, boardId, input, registry) {
    const row = await readProposal(tx, boardId, input.proposalId);
    if (row === null) return [];
    const stored = registry.get(row.commandName);
    const ids = row.proposedBy === 'anson' ? [ANSON_USER_ID] : [];
    if (stored === undefined) return ids;
    const edited = withEdits(stored.changeKeys, row.input, input.edits);
    return [...ids, ...usersNamedBy(stored, edited.ok ? [row.input, edited.value] : [row.input])];
  },
  load: (tx, ctx, input) => loadPending(tx, ctx.board.id, input.proposalId),
  async run(tx, ctx, input, { row }) {
    if (ctx.actorUserId === null) throw new Error('proposal.accept needs an acting user');
    // Defence in depth: `load` already did both under the lock.
    if (row.boardId !== ctx.board.id || row.status !== 'pending') {
      throw new Error('the proposal is not pending on this board');
    }
    const stored = ctx.registry.get(row.commandName);
    if (stored === undefined || stored.scope !== 'board') {
      return err(commandError('invalid_state', 'The command of this proposal is not available.'));
    }
    const spec = stored.changeKeys;
    const edited = withEdits(spec, row.input, input.edits);
    if (!edited.ok) return edited;
    const chosen = chooseFields(spec, edited.value, row.preview, input.fields);
    if (!chosen.ok) return chosen;
    const conflict =
      row.itemId === null
        ? null
        : await computeConflict(tx, ctx.board.id, {
            ...row,
            itemId: row.itemId,
            changeValues: changeValuesOf(spec, edited.value),
          });
    const plan = planFields(spec, chosen.value, conflict, input.overwrite === true);
    if (plan.dropped.length > 0 && plan.apply.length === 0) {
      return err(
        commandError(
          'version_conflict',
          'Everything this proposal changes was changed since. Accept with overwrite to apply it anyway.',
          { current: { conflict } },
        ),
      );
    }
    let effective = keepOnly(spec, edited.value, new Set(plan.apply));
    if (row.itemId !== null && 'expectedVersion' in effective) {
      const rows = await tx.query<{ version: number }>(
        'SELECT version FROM items WHERE board_id = $1 AND id = $2',
        [ctx.board.id, row.itemId],
      );
      const version = rows[0]?.version;
      if (version === undefined) return err(commandError('not_found', 'Item not found.'));
      effective = { ...effective, expectedVersion: version };
    }
    const parsed = parseInput(stored.input, effective);
    if (!parsed.ok) return parsed;

    const actor = proposerActor(row);
    const onBehalfOf = mintOnBehalfOf(ctx.actorUserId, row.id);
    const child: RunContext = {
      ...ctx,
      actor,
      onBehalfOf,
      actorUserId: actor.type === 'anson' ? ANSON_USER_ID : null,
      approver: ctx.board,
      // Overwrite: a command that declares `overwriteSkipsVersion` (a sprint or a comment: no
      // field-level conflict check) is applied over whatever changed since, so its stored
      // `expectedVersion` is not compared. Item commands are never in that list.
      skipVersionCheck: input.overwrite === true && stored.overwriteSkipsVersion,
    };
    const ran = await applyParsed(tx, stored, parsed.value, child);
    if (!ran.ok) return ran;

    const approvedBy = ctx.actorUserId;
    const decision = {
      fields: input.fields ?? null,
      edits: input.edits ?? null,
      overwrite: input.overwrite === true,
      dropped: plan.dropped,
    };
    const finalInput = parsed.value;
    return ok({
      value: {
        proposalId: row.id,
        status: 'accepted' as const,
        applied: plan.apply,
        dropped: plan.dropped,
        result: ran.value.value,
      },
      events: [
        decisionEvent(row, 'accepted', {
          applied: plan.apply.length,
          dropped: plan.dropped.length,
          edited: input.edits !== undefined,
          overwrite: input.overwrite === true,
        }),
      ],
      delegated: {
        actor,
        onBehalfOf,
        run: ran.value,
        // The stored command's events are inserted now: the proposal can name them.
        async afterInsert(tx2, inserted) {
          await closeProposal(
            tx2,
            row,
            `status = 'accepted', decided_by = $3, decided_at = $4, decision = $5::jsonb,
               final_input = $6::jsonb, result_event_ids = $7::bigint[], updated_at = $4`,
            [
              approvedBy,
              ctx.now,
              JSON.stringify(decision),
              JSON.stringify(finalInput),
              inserted.slice(0, 1000).map((e) => String(e.id)),
            ],
          );
          // The proposal is accepted now: warm-up and earned autonomy read it (design 8.5). The
          // announcement of an ended warm-up comes back for the pipeline to insert.
          return afterProposalDecided(tx2, {
            boardId: ctx.board.id,
            now: ctx.now,
            proposal: { ...row, status: 'accepted' },
          });
        },
      },
    });
  },
});
