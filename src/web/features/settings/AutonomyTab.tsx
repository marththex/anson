import { useId, useState } from 'react';
import type { ChangeEvent, ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AUTONOMY_MODES, isLevelAllowed } from '../../../shared/autonomy.js';
import type { AutonomyActionType, AutonomyLevel, AutonomyMode } from '../../../shared/autonomy.js';
import { SUGGESTION_SNOOZE_DAYS } from '../../../shared/commands/suggestions.js';
import { useLatest } from '../../api/client.js';
import { ApiQueryError, getJson } from '../../api/query.js';
import { useBoard } from '../../app/boardContext.js';
import { useAnnouncer } from '../../components/Announcer.js';
import { useAnsonStatus } from '../chat/AnsonStatus.js';
import { queryKeys } from '../live/queryKeys.js';
import { decideSuggestion, plainName, useOpenSuggestions } from '../panel/panelApi.js';
import type { Suggestion } from '../panel/panelApi.js';
import { BudgetForm } from './BudgetForm.js';
import {
  ACTION_ROWS,
  LEVEL_LABELS,
  MODE_HINTS,
  MODE_LABELS,
  autonomyKey,
  autonomyProblem,
} from './autonomyTypes.js';
import type { AutonomyView } from './autonomyTypes.js';
import { runBoardCommand } from './boardCommand.js';

const DRAFT_NOW: Record<AutonomyLevel, string> = {
  auto: 'Draft a story is Auto, so Anson creates stories without asking.',
  ask: 'Draft a story is set to Ask first, so Anson still proposes stories.',
  never: 'Draft a story is set to Never, so Anson may not create stories.',
};

const percent = (ratio: number): string => `${Math.round(ratio * 1000) / 10}%`;

/** Drafting warm-up status and what it means (REQ-DRAFT-07, REQ-AUTO-11). */
function WarmUp({
  warmup,
  draftLevel,
}: {
  warmup: AutonomyView['warmup'];
  draftLevel: AutonomyLevel;
}): ReactNode {
  const headingId = useId();
  const status = warmup.done
    ? `Warm-up is over. ${DRAFT_NOW[draftLevel]}`
    : !warmup.applies
      ? 'Warm-up has not finished, but it changes nothing now: Draft a story is set to Never, so Anson may not create stories at all.'
      : 'Warm-up is not done. Until it is, Anson asks before it creates a story, whatever the table says (unless Draft a story is set to Never).';
  return (
    <section aria-labelledby={headingId}>
      <h2 id={headingId}>Drafting warm-up</h2>
      <p role="status">{status}</p>
      <ul>
        <li>
          Accepted story drafts so far: {warmup.acceptedDrafts} (the warm-up needs {warmup.needed}
          ).
        </li>
        <li>
          Median edit ratio of the latest {warmup.needed} accepted drafts:{' '}
          {warmup.medianEditRatio === null
            ? `not measured yet (it needs ${warmup.needed} accepted drafts)`
            : percent(warmup.medianEditRatio)}
          ; it must be {percent(warmup.maxMedian)} or less.
        </li>
        <li>
          Warm-up over: {warmup.done ? 'yes' : 'no'}. It ends when enough drafts are accepted with
          few edits, or as soon as an Owner sets Draft a story by hand.
        </li>
      </ul>
      <p>
        The edit ratio is how much of a draft a person changed before accepting it: 0% is accepted
        as written.
      </p>
      <p>
        Earned autonomy: when you accept a suggestion, Anson does that kind of change without
        asking. If you set that level back to Ask first and no suggestion is open, Anson may suggest
        it again at the next decision that qualifies. If you set a level to Ask first or Never while
        a suggestion for it is open, or dismiss that suggestion, Anson waits{' '}
        {SUGGESTION_SNOOZE_DAYS} days before suggesting that action again.
      </p>
    </section>
  );
}

function Suggestions({
  boardKey,
  headingId,
  disabled,
  onDecide,
}: {
  boardKey: string;
  headingId: string;
  disabled: boolean;
  onDecide: (suggestion: Suggestion, accept: boolean) => void;
}): ReactNode {
  const suggestions = useOpenSuggestions(boardKey, true);
  const open = (suggestions.data?.items ?? []).filter((s) => s.status === 'open');
  return (
    <section aria-labelledby={headingId}>
      <h2 id={headingId} tabIndex={-1}>
        Suggestions
      </h2>
      {suggestions.isError && suggestions.data === undefined ? (
        <p role="alert">
          Could not load the suggestions.{' '}
          <button type="button" onClick={() => void suggestions.refetch()}>
            Retry
          </button>
        </p>
      ) : suggestions.data === undefined ? (
        <p role="status">Loading suggestions</p>
      ) : open.length === 0 ? (
        <p>
          No suggestions right now. When you have approved almost every one of Anson&apos;s last 50
          proposals of one kind, Anson offers to do that kind on its own.
        </p>
      ) : (
        <ul>
          {open.map((s) => {
            const action = plainName(s.actionType);
            const approved = Number(s.stats.approved);
            const window = Number(s.stats.window);
            return (
              <li key={s.id}>
                <p>
                  Let Anson {action} on its own?{' '}
                  {Number.isFinite(approved) && Number.isFinite(window)
                    ? `You approved ${approved} of its last ${window} proposals to ${action}.`
                    : ''}
                </p>
                <button
                  type="button"
                  aria-disabled={disabled || undefined}
                  aria-label={`Accept suggestion: ${action}`}
                  onClick={() => {
                    if (!disabled) onDecide(s, true);
                  }}
                >
                  Accept
                </button>{' '}
                <button
                  type="button"
                  aria-disabled={disabled || undefined}
                  aria-label={`Dismiss suggestion: ${action}`}
                  onClick={() => {
                    if (!disabled) onDecide(s, false);
                  }}
                >
                  Dismiss
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function OwnerAutonomy({ boardKey }: { boardKey: string }): ReactNode {
  const queryClient = useQueryClient();
  const { announce } = useAnnouncer();
  const begin = useLatest();
  const modeId = useId();
  const matrixId = useId().replace(/:/g, '');
  const suggestionsId = `${matrixId}-suggestions`;
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const [rowProblem, setRowProblem] = useState<{ type: AutonomyActionType; text: string }>();
  const query = useQuery({
    queryKey: autonomyKey(boardKey),
    queryFn: getJson<AutonomyView>(`/api/boards/${encodeURIComponent(boardKey)}/autonomy`),
  });

  if (query.error instanceof ApiQueryError && query.error.code === 'forbidden') {
    return <p role="alert">Only an Owner can change the autonomy settings.</p>;
  }
  if (query.isError && query.data === undefined) {
    return (
      <p role="alert">
        Could not load the autonomy settings.{' '}
        <button type="button" onClick={() => void query.refetch()}>
          Retry
        </button>
      </p>
    );
  }
  if (query.data === undefined) return <p role="status">Loading autonomy settings</p>;
  const view = query.data;

  const refresh = (): Promise<unknown> =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.anson(boardKey) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.panel(boardKey) }),
    ]);

  /** One write at a time; a response that is no longer current is ignored. */
  const write = async (
    name: string,
    input: unknown,
    done: string,
    fail: string,
    row?: AutonomyActionType,
    focusId?: string,
  ): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setProblem(undefined);
    setRowProblem(undefined);
    const current = begin();
    const result = await runBoardCommand(boardKey, name, input);
    if (!current()) return;
    if (!result.ok) {
      const text = autonomyProblem(result.error, fail);
      if (row === undefined) setProblem(text);
      else setRowProblem({ type: row, text });
      setBusy(false);
      return;
    }
    await refresh();
    if (!current()) return;
    setBusy(false);
    if (focusId !== undefined) document.getElementById(focusId)?.focus();
    announce(done);
  };

  const chooseMode = (mode: AutonomyMode, reset = false): void =>
    void write(
      'autonomy.setMode',
      { mode },
      `${MODE_LABELS[mode]} chosen. The table now shows its levels.`,
      'The mode could not be changed. Try again.',
      undefined,
      reset ? `${modeId}-${mode}` : undefined,
    );

  const chooseLevel = (type: AutonomyActionType, level: AutonomyLevel): void => {
    const label = ACTION_ROWS.find((r) => r.type === type)?.label ?? plainName(type);
    void write(
      'autonomy.setLevel',
      { actionType: type, level },
      `${label} set to ${LEVEL_LABELS[level]}.`,
      'The level could not be changed. Try again.',
      type,
    );
  };

  const decide = async (suggestion: Suggestion, accept: boolean): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setProblem(undefined);
    const current = begin();
    const result = await decideSuggestion(boardKey, suggestion.id, accept);
    if (!current()) return;
    if (!result.ok) {
      setProblem(autonomyProblem(result.error, 'The suggestion could not be decided. Try again.'));
      setBusy(false);
      await queryClient.invalidateQueries({ queryKey: queryKeys.panel(boardKey) });
      return;
    }
    await refresh();
    if (!current()) return;
    setBusy(false);
    // The decided card is gone: keep the keyboard user in the list.
    document.getElementById(suggestionsId)?.focus();
    const action = plainName(suggestion.actionType);
    announce(
      accept
        ? `Anson may now ${action} on its own.`
        : `Dismissed. Anson will not suggest this again for ${SUGGESTION_SNOOZE_DAYS} days.`,
    );
  };

  const togglePause = (): void =>
    void write(
      view.paused ? 'anson.resume' : 'anson.pause',
      {},
      view.paused ? 'Anson resumed' : 'Anson paused',
      view.paused
        ? 'Anson could not be resumed. Try again.'
        : 'Anson could not be paused. Try again.',
    );

  return (
    <div>
      {problem !== undefined ? <p role="alert">{problem}</p> : null}

      <section aria-labelledby={`${modeId}-h`}>
        <h2 id={`${modeId}-h`}>Mode</h2>
        <fieldset aria-busy={busy || undefined}>
          <legend>How much Anson does without asking</legend>
          {AUTONOMY_MODES.map((mode) => (
            <p key={mode}>
              <label>
                <input
                  type="radio"
                  id={`${modeId}-${mode}`}
                  name={`${modeId}-mode`}
                  value={mode}
                  checked={view.mode === mode}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => {
                    if (e.target.checked) chooseMode(mode);
                  }}
                />{' '}
                {MODE_LABELS[mode]}
                {view.mode === mode && view.custom ? ' (custom)' : ''}
              </label>
              <br />
              <span className="form-hint">{MODE_HINTS[mode]}</span>
            </p>
          ))}
        </fieldset>
        <p>
          Choosing a mode replaces every level in the table below with that mode&apos;s levels.
          {view.custom
            ? ` You changed individual levels after choosing ${MODE_LABELS[view.mode]}, so it is marked custom.`
            : ''}
        </p>
        {view.custom ? (
          <p>
            <button
              type="button"
              aria-disabled={busy || undefined}
              onClick={() => chooseMode(view.mode, true)}
            >
              Reset to {MODE_LABELS[view.mode]}
            </button>
          </p>
        ) : null}
      </section>

      <section aria-labelledby={`${modeId}-p`}>
        <h2 id={`${modeId}-p`}>Pause</h2>
        <p role="status">
          {view.paused
            ? 'Anson is paused: it makes no changes and answers no messages.'
            : 'Anson is active.'}
        </p>
        <button type="button" aria-disabled={busy || undefined} onClick={togglePause}>
          {view.paused ? 'Resume Anson' : 'Pause Anson'}
        </button>
      </section>

      <section aria-labelledby={`${modeId}-m`}>
        <h2 id={`${modeId}-m`}>What Anson may do on its own</h2>
        <p>
          Auto: Anson makes the change and you can undo it. Ask first: Anson proposes it and waits
          for a person. Never: Anson may not do it. Anson cannot change members, roles, its own
          settings or budgets, or delete data, whatever is chosen here.
        </p>
        <table className="data-table">
          <caption>Level for each kind of change Anson can make</caption>
          <thead>
            <tr>
              <th scope="col">Change</th>
              <th scope="col">Covers</th>
              <th scope="col" id={`${matrixId}-level`}>
                Level
              </th>
            </tr>
          </thead>
          <tbody>
            {ACTION_ROWS.map((row) => {
              const levels: AutonomyLevel[] = (['auto', 'ask', 'never'] as const).filter((l) =>
                isLevelAllowed(row.type, l),
              );
              const error = rowProblem?.type === row.type ? rowProblem.text : undefined;
              return (
                <tr key={row.type}>
                  <th scope="row" id={`${matrixId}-${row.type}`}>
                    {row.label}
                  </th>
                  <td>{row.covers}</td>
                  <td>
                    <select
                      aria-labelledby={`${matrixId}-${row.type} ${matrixId}-level`}
                      aria-describedby={error ? `${matrixId}-${row.type}-error` : undefined}
                      aria-invalid={error ? true : undefined}
                      value={view.matrix[row.type]}
                      aria-disabled={busy || undefined}
                      onChange={(e) => chooseLevel(row.type, e.target.value as AutonomyLevel)}
                    >
                      {levels.map((l) => (
                        <option key={l} value={l}>
                          {LEVEL_LABELS[l]}
                        </option>
                      ))}
                    </select>
                    {error ? (
                      <p id={`${matrixId}-${row.type}-error`} role="alert" className="form-error">
                        {error}
                      </p>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      <Suggestions
        boardKey={boardKey}
        headingId={suggestionsId}
        disabled={busy}
        onDecide={(s, accept) => void decide(s, accept)}
      />

      <WarmUp warmup={view.warmup} draftLevel={view.matrix.draft_story} />

      <section aria-labelledby={`${modeId}-b`}>
        <h2 id={`${modeId}-b`}>Token budgets</h2>
        <BudgetForm
          boardKey={boardKey}
          runTokens={view.budget.runTokens}
          dayTokens={view.budget.dayTokens}
          canEdit
        />
      </section>
    </div>
  );
}

/** What a Member or Viewer sees: the facts the sidebar already shows, with nothing to change. */
function ReadOnlyAutonomy({ boardKey, role }: { boardKey: string; role: string }): ReactNode {
  const status = useAnsonStatus(boardKey);
  return (
    <div>
      <p>
        Only an Owner can change the mode, the levels, the budgets and the suggestions.{' '}
        {role === 'viewer'
          ? 'A Viewer cannot pause or resume Anson.'
          : 'You can pause and resume Anson from the sidebar.'}
      </p>
      {status === undefined ? (
        <p role="status">Loading</p>
      ) : (
        <dl className="settings-facts">
          <dt>Mode</dt>
          <dd>{MODE_LABELS[status.mode]}</dd>
          <dt>State</dt>
          <dd>{status.paused ? 'Paused' : 'Active'}</dd>
          <dt>Share of today&apos;s token budget used</dt>
          <dd>{status.budget.percent}%</dd>
        </dl>
      )}
    </div>
  );
}

/**
 * Settings, Autonomy tab (design 16.9, REQ-AUTO-01, 02, 03, 11, 12): the mode, the per-action
 * levels, the pause state, earned-autonomy suggestions, the drafting warm-up and the token
 * budgets. Owners (and Admins, who act as Owners) edit; everyone else reads the short summary.
 */
export function AutonomyTab(): ReactNode {
  const { board, role } = useBoard();
  return role === 'owner' ? (
    <OwnerAutonomy boardKey={board.key} />
  ) : (
    <ReadOnlyAutonomy boardKey={board.key} role={role} />
  );
}
