import { suggestionDecideInput } from '../../shared/commands/suggestions.js';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import { snoozeEnd } from '../anson/earned.js';
import { applyCommand, mergeRuns } from './apply.js';
import { autonomySetLevel } from './autonomy-commands.js';
import { defineCommand } from './define.js';
import type { CommandRun } from './types.js';

/**
 * `suggestion.decide` (Owner, design 4.3 and 8.5, REQ-AUTO-11#3): the Owner accepts or dismisses
 * an earned-autonomy suggestion ("let Anson do X automatically?"). Anson cannot call it
 * (`ansonAllowed` stays false), and it has no action types: it is a person's decision about the
 * matrix, like `autonomy.setLevel`.
 *
 * - `load` locks the suggestion row (`FOR UPDATE`, board-scoped, under the board lock the
 *   pipeline took first) and refuses one that is not on this board (`not_found`) or not open
 *   (`invalid_state`), so a suggestion is decided once, also when two Owners press the button
 *   together: the second finds it decided. `run` updates it with `status = 'open'` in the
 *   statement as well.
 * - **Accept** runs `autonomy.setLevel` for the action type with `level: 'auto'` and
 *   `viaSuggestionId` as a child command (same transaction, same actor and command id), then sets
 *   the suggestion to `accepted` itself. `setLevel` writes its `board.autonomyLevelSet` event and
 *   `autonomy.level_set` audit row only when the cell changes (a cell that is `auto` already
 *   records nothing), so the suggestion is still marked accepted and the only trace is the
 *   `suggestion.decided` audit row. Accepting a `draft_story` suggestion while warm-up runs ends
 *   warm-up like any explicit set of that cell.
 * - **Dismiss** sets `dismissed` and `snooze_until = now + 30 days` on that row; `earned.ts` reads
 *   "snoozed" from dismissed rows, and a dismissed row is not open, so a new suggestion for the
 *   type is possible once the snooze has passed.
 * - `decided_by` and `decided_at` are set in the same statement (`decided_at` is set exactly when
 *   the status leaves `open`, a check of the table). `now` is the command's clock.
 * - Audit: `suggestion.decided` with ids and the choice. No event of its own (design 4.3).
 */

interface SuggestionRow {
  id: string;
  action_type: string;
  status: 'open' | 'accepted' | 'dismissed';
}

interface DecideState {
  suggestion: SuggestionRow;
}

export const suggestionDecide = defineCommand({
  name: 'suggestion.decide',
  input: suggestionDecideInput,
  minRole: 'owner',
  versionOf: null,
  async load(tx, ctx, input): Promise<Result<DecideState>> {
    const rows = await tx.query<SuggestionRow>(
      `SELECT id, action_type, status FROM autonomy_suggestions
        WHERE board_id = $1 AND id = $2 FOR UPDATE`,
      [ctx.board.id, input.suggestionId],
    );
    const suggestion = rows[0];
    if (suggestion === undefined) return err(commandError('not_found', 'Suggestion not found.'));
    if (suggestion.status !== 'open') {
      return err(
        commandError('invalid_state', `This suggestion was ${suggestion.status} already.`),
      );
    }
    return ok({ suggestion });
  },
  async run(tx, ctx, input, { suggestion }) {
    if (ctx.actorUserId === null) throw new Error('suggestion.decide needs an acting user');
    const children: CommandRun<unknown>[] = [];
    let levelChanged = false;
    if (input.accept) {
      const set = await applyCommand(
        tx,
        autonomySetLevel,
        { actionType: suggestion.action_type, level: 'auto', viaSuggestionId: suggestion.id },
        { ...ctx, viaSuggestion: suggestion.id },
      );
      if (!set.ok) return set;
      children.push(set.value);
      levelChanged = (set.value.value as { changed?: boolean }).changed === true;
    }
    const snoozeUntil = input.accept ? null : snoozeEnd(ctx.now);
    const updated = await tx.query<{ id: string }>(
      `UPDATE autonomy_suggestions
          SET status = $3, decided_by = $4, decided_at = $5, snooze_until = $6
        WHERE board_id = $1 AND id = $2 AND status = 'open' RETURNING id`,
      [
        ctx.board.id,
        suggestion.id,
        input.accept ? 'accepted' : 'dismissed',
        ctx.actorUserId,
        ctx.now,
        snoozeUntil,
      ],
    );
    if (updated.length !== 1) throw new Error('an open suggestion could not be decided');
    return ok(
      mergeRuns(
        {
          suggestionId: suggestion.id,
          actionType: suggestion.action_type,
          status: input.accept ? ('accepted' as const) : ('dismissed' as const),
          levelChanged,
          snoozeUntil: snoozeUntil === null ? null : snoozeUntil.toISOString(),
        },
        [
          ...children,
          {
            value: undefined,
            events: [],
            audit: {
              action: 'suggestion.decided',
              details: {
                boardId: ctx.board.id,
                suggestionId: suggestion.id,
                accepted: input.accept,
              },
            },
          },
        ],
      ),
    );
  },
});
