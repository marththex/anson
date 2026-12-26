import { useState } from 'react';
import type { ReactNode } from 'react';
import { api, useLatest } from '../../api/client.js';
import { useAuth } from '../../app/auth.js';
import type { WizardState, WizardStep } from '../../../shared/wizard.js';
import { StepBoard } from './StepBoard.js';
import { StepInterview } from './StepInterview.js';
import { StepInvite } from './StepInvite.js';
import { StepModel } from './StepModel.js';
import { clearWizardBoard, writeWizardBoard } from './wizardBoard.js';
import { AnsonOffNotice } from '../anson/AnsonOff.js';
import { WizardProgress, knownSteps, visibleStep } from './WizardSteps.js';

export interface WizardProgressState {
  done: readonly string[];
  skipped: readonly string[];
}

/**
 * The setup steps after the admin account: connect a model (skippable), the first board, invites and,
 * when a model is connected, "Tell Anson about the project". Progress is saved with
 * `PUT /api/setup/wizard` after every step, so a reload resumes at the server's step. The board key
 * is held here for step 4; a reload at step 4 gets it back from the caller (`boardKey`).
 */
export function Wizard({
  initial,
  boardKey: initialKey,
  onFinished,
}: {
  initial: WizardProgressState;
  boardKey?: string | undefined;
  /** Called when every shown step is settled; the key is the board made or found, if any. */
  onFinished: (boardKey: string | undefined, modelSkipped: boolean) => void;
}): ReactNode {
  const begin = useLatest();
  const { state } = useAuth();
  const userId = state.status === 'signed-in' ? state.user.id : undefined;
  const [progress, setProgress] = useState<WizardProgressState>(initial);
  const [boardKey, setBoardKey] = useState<string | undefined>(initialKey);
  const [saving, setSaving] = useState(false);
  const step = visibleStep(progress.done, progress.skipped);

  /** Saves the new progress. A failed save is not fatal: the board exists, the next step goes on. */
  const save = async (done: WizardStep[], skipped: WizardStep[]): Promise<WizardProgressState> => {
    const next = { done, skipped };
    const result = await api.request<WizardState>('PUT', '/api/setup/wizard', {
      body: { done, skipped },
    });
    return result.ok
      ? { done: knownSteps(result.value.done), skipped: knownSteps(result.value.skipped) }
      : next;
  };

  const advance = async (
    key: string | undefined,
    add: { done?: WizardStep[]; skipped?: WizardStep[] },
  ): Promise<void> => {
    if (saving) return;
    setSaving(true);
    const current = begin();
    const done = knownSteps([...progress.done, ...(add.done ?? [])]);
    const skipped = knownSteps([...progress.skipped, ...(add.skipped ?? [])]);
    const next = await save(done, skipped);
    if (!current()) return;
    setSaving(false);
    setBoardKey(key);
    if (key !== undefined && userId !== undefined) writeWizardBoard(userId, key);
    setProgress(next);
    if (visibleStep(next.done, next.skipped) === 'complete') {
      clearWizardBoard();
      onFinished(key, next.skipped.includes('model'));
    }
  };

  return (
    <section>
      <WizardProgress current={step} done={progress.done} skipped={progress.skipped} />
      {progress.skipped.includes('model') && step !== 'complete' ? (
        <AnsonOffNotice>
          The board works manually; chat, drafting and suggestions stay off.{' '}
        </AnsonOffNotice>
      ) : null}
      {step === 'model' ? (
        <StepModel
          busy={saving}
          onContinue={() => void advance(boardKey, { done: ['model'] })}
          onSkip={() => void advance(boardKey, { skipped: ['model', 'project'] })}
        />
      ) : null}
      {step === 'board' ? (
        <StepBoard
          skipping={saving}
          onCreated={(key) => void advance(key, { done: ['board'] })}
          onSkip={() => void advance(undefined, { skipped: ['board', 'invite', 'project'] })}
        />
      ) : null}
      {step === 'invite' && boardKey !== undefined ? (
        <StepInvite
          boardKey={boardKey}
          finishing={saving}
          onFinish={(created) =>
            void advance(boardKey, created > 0 ? { done: ['invite'] } : { skipped: ['invite'] })
          }
        />
      ) : null}
      {step === 'project' && boardKey !== undefined ? (
        <StepInterview
          boardKey={boardKey}
          finishing={saving}
          onFinish={() => void advance(boardKey, { done: ['project'] })}
          onSkip={() => void advance(boardKey, { skipped: ['project'] })}
        />
      ) : null}
    </section>
  );
}
