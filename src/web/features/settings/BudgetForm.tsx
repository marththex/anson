import { useId, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { BUDGET_DAY_TOKENS, BUDGET_RUN_TOKENS } from '../../../shared/commands/autonomy.js';
import { useLatest } from '../../api/client.js';
import { useAnnouncer } from '../../components/Announcer.js';
import { ErrorSummary, errorFor, fieldId, useFormProblems } from '../../components/FormParts.js';
import type { FieldProblem } from '../../components/FormParts.js';
import { Field } from '../boards/Field.js';
import { queryKeys } from '../live/queryKeys.js';
import { autonomyProblem } from './autonomyTypes.js';
import { runBoardCommand } from './boardCommand.js';

const nf = new Intl.NumberFormat('en-US');

/** A whole number typed with digits (and optional thousands commas), or undefined. */
function wholeNumber(text: string): number | undefined {
  const clean = text.trim().replace(/,/g, '');
  return /^\d{1,12}$/.test(clean) ? Number(clean) : undefined;
}

function validate(run: string, day: string): FieldProblem[] {
  const problems: FieldProblem[] = [];
  const r = wholeNumber(run);
  const d = wholeNumber(day);
  const runRange = `${nf.format(BUDGET_RUN_TOKENS.min)} to ${nf.format(BUDGET_RUN_TOKENS.max)}`;
  const dayRange = `${nf.format(BUDGET_DAY_TOKENS.min)} to ${nf.format(BUDGET_DAY_TOKENS.max)}`;
  if (r === undefined || r < BUDGET_RUN_TOKENS.min || r > BUDGET_RUN_TOKENS.max) {
    problems.push({
      name: 'runTokens',
      message: `The budget for one run must be a whole number from ${runRange} tokens.`,
    });
  }
  if (d === undefined || d < BUDGET_DAY_TOKENS.min || d > BUDGET_DAY_TOKENS.max) {
    problems.push({
      name: 'dayTokens',
      message: `The budget for one day must be a whole number from ${dayRange} tokens.`,
    });
  }
  return problems;
}

/**
 * Token budgets (REQ-AUTO-12#1): a per-run and a per-day limit. Owners edit; `canEdit` false
 * shows the same fields read-only. A run stops before a model call that could pass either limit.
 */
export function BudgetForm({
  boardKey,
  runTokens,
  dayTokens,
  canEdit,
}: {
  boardKey: string;
  runTokens: number;
  dayTokens: number;
  canEdit: boolean;
}): ReactNode {
  const formId = useId().replace(/:/g, '');
  const [form, { formRef, summaryRef }] = useFormProblems(formId);
  const queryClient = useQueryClient();
  const { announce } = useAnnouncer();
  const begin = useLatest();
  const [run, setRun] = useState(String(runTokens));
  const [day, setDay] = useState(String(dayTokens));
  const [seen, setSeen] = useState({ runTokens, dayTokens });
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);

  // A change from elsewhere replaces the fields while they hold no unsaved edit.
  if (seen.runTokens !== runTokens || seen.dayTokens !== dayTokens) {
    if (run === String(seen.runTokens) && day === String(seen.dayTokens)) {
      setRun(String(runTokens));
      setDay(String(dayTokens));
    }
    setSeen({ runTokens, dayTokens });
  }

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    setSaved(false);
    const problems = validate(run, day);
    if (problems.length > 0) {
      form.fail(problems);
      return;
    }
    form.clear();
    setBusy(true);
    const current = begin();
    const result = await runBoardCommand(boardKey, 'budget.set', {
      runTokens: wholeNumber(run),
      dayTokens: wholeNumber(day),
    });
    if (!current()) return;
    setBusy(false);
    if (!result.ok) {
      form.fail([], autonomyProblem(result.error, 'The budgets could not be saved. Try again.'));
      return;
    }
    setSaved(true);
    announce('Budgets saved');
    await queryClient.invalidateQueries({ queryKey: queryKeys.anson(boardKey) });
  };

  const runError = errorFor(form.problems, 'runTokens');
  const dayError = errorFor(form.problems, 'dayTokens');
  const hint = (range: { min: number; max: number }): string =>
    `${nf.format(range.min)} to ${nf.format(range.max)} tokens.`;
  return (
    <form ref={formRef} onSubmit={(e) => void submit(e)} noValidate aria-label="Token budgets">
      <ErrorSummary
        formId={formId}
        problems={form.problems}
        general={form.general}
        summaryRef={summaryRef}
      />
      <Field
        formId={formId}
        name="runTokens"
        label="Tokens per run"
        hint={`A run stops before a model call that could pass this. ${hint(BUDGET_RUN_TOKENS)}`}
        error={runError}
      >
        {(props) => (
          <input
            {...props}
            id={fieldId(formId, 'runTokens')}
            name="runTokens"
            type="text"
            inputMode="numeric"
            value={run}
            readOnly={!canEdit}
            onChange={(e) => setRun(e.target.value)}
          />
        )}
      </Field>
      <Field
        formId={formId}
        name="dayTokens"
        label="Tokens per day"
        hint={`Counted for the board's day. ${hint(BUDGET_DAY_TOKENS)}`}
        error={dayError}
      >
        {(props) => (
          <input
            {...props}
            id={fieldId(formId, 'dayTokens')}
            name="dayTokens"
            type="text"
            inputMode="numeric"
            value={day}
            readOnly={!canEdit}
            onChange={(e) => setDay(e.target.value)}
          />
        )}
      </Field>
      {canEdit ? (
        <p>
          <button type="submit" aria-disabled={busy || undefined}>
            Save budgets
          </button>{' '}
          {saved ? <span role="status">Budgets saved.</span> : null}
        </p>
      ) : null}
    </form>
  );
}
