import { useEffect, useId, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, Navigate } from 'react-router';
import { api, useLatest } from '../api/client.js';
import { useAuth } from '../app/auth.js';
import { useAnnouncer } from '../components/Announcer.js';
import {
  EMAIL_MESSAGE,
  ErrorSummary,
  PASSWORD_MESSAGE,
  TextField,
  USERNAME_MESSAGE,
  emailOk,
  errorFor,
  formText,
  passwordLengthOk,
  retryMessage,
  useFormProblems,
  usernameOk,
} from '../components/FormParts.js';
import type { FieldProblem } from '../components/FormParts.js';
import { Wizard } from '../features/wizard/Wizard.js';
import { pickWizardBoard, readWizardBoard } from '../features/wizard/wizardBoard.js';
import {
  StepHeading,
  WizardProgress,
  knownSteps,
  visibleStep,
} from '../features/wizard/WizardSteps.js';
import { SetupComplete } from './SetupComplete.js';
import type { WizardState } from '../../shared/wizard.js';

const CODE_MESSAGE = 'Enter the setup code that the server printed when it started.';
const WRONG_CODE_MESSAGE = 'The setup code is not correct. Check the code the server printed.';
const DISPLAY_NAME_MESSAGE =
  'Enter a display name of up to 200 characters, without control characters.';

const PATH_MESSAGES: Record<string, string> = {
  displayName: DISPLAY_NAME_MESSAGE,
  username: USERNAME_MESSAGE,
  email: EMAIL_MESSAGE,
  password: PASSWORD_MESSAGE,
};

interface StatusBody {
  needsSetup: boolean;
}

interface CreatedBody {
  user: { displayName?: string };
  csrfToken: string;
  wizard: WizardState;
}

type Phase =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'form' }
  | { kind: 'redirect' }
  | { kind: 'wizard'; done: string[]; skipped: string[]; boardKey?: string | undefined }
  | { kind: 'to-board'; key: string }
  | { kind: 'no-session' }
  | { kind: 'complete'; displayName?: string | undefined; modelSkipped?: boolean };

function serverProblem(path: string, message: string): FieldProblem | undefined {
  const name = path.split('.')[0] ?? '';
  const known = PATH_MESSAGES[name];
  if (known === undefined) return undefined;
  if (message === 'Already in use.' && name === 'username') {
    return { name, message: 'That username is not available.' };
  }
  return { name, message: known };
}

/** First-run setup (REQ-ACC-01, 02, 09). Phase 1 shows the admin step, then "Setup complete". */
export function Setup(): ReactNode {
  const { state } = useAuth();
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const authStatus = state.status;
  const role = state.status === 'signed-in' ? state.user.role : undefined;
  const userId = state.status === 'signed-in' ? state.user.id : undefined;
  const signedInName = state.status === 'signed-in' ? state.user.displayName : undefined;

  useEffect(() => {
    if (phase.kind !== 'loading' || authStatus === 'loading') return;
    const controller = new AbortController();
    const stale = (): boolean => controller.signal.aborted;
    const run = async (): Promise<void> => {
      const status = await api.get<StatusBody>('/api/setup/status', controller.signal);
      if (stale()) return;
      if (!status.ok) {
        setPhase({ kind: 'error' });
        return;
      }
      if (status.value.needsSetup) {
        setPhase({ kind: 'form' });
        return;
      }
      if (authStatus !== 'signed-in' || role !== 'admin') {
        setPhase({ kind: 'redirect' });
        return;
      }
      // Setup was done: resume at the server's step.
      const wizard = await api.get<WizardState>('/api/setup/wizard', controller.signal);
      if (stale()) return;
      if (!wizard.ok) {
        setPhase(wizard.error.code === 'forbidden' ? { kind: 'redirect' } : { kind: 'error' });
        return;
      }
      const done = knownSteps(wizard.value.done);
      const skipped = knownSteps(wizard.value.skipped);
      const step = visibleStep(done, skipped);
      // Steps 3 and 4 need the board that step 3 made; read it back from the board list.
      const boards = await api.get<{ items: Array<{ key: string; archived: boolean }> }>(
        '/api/boards',
        controller.signal,
      );
      if (stale()) return;
      if (!boards.ok) {
        // A failed read is not "no board": offer a retry instead of guessing.
        setPhase({ kind: 'error' });
        return;
      }
      const boardKey = pickWizardBoard(boards.value.items, readWizardBoard(userId));
      if (step === 'complete') {
        setPhase(
          boardKey !== undefined
            ? { kind: 'to-board', key: boardKey }
            : {
                kind: 'complete',
                displayName: signedInName,
                modelSkipped: skipped.includes('model'),
              },
        );
      } else if ((step === 'invite' || step === 'project') && boardKey === undefined) {
        // The board is gone from the list: offer step 3 again.
        setPhase({ kind: 'wizard', done: done.filter((s) => s !== 'board'), skipped });
      } else if (step === 'board' && boardKey !== undefined) {
        // A board exists but step 3 was never saved: never offer a second one. Save it and go on.
        const saved = await api.request<WizardState>('PUT', '/api/setup/wizard', {
          body: { done: [...done, 'board'], skipped },
          signal: controller.signal,
        });
        if (stale()) return;
        setPhase({
          kind: 'wizard',
          done: saved.ok ? knownSteps(saved.value.done) : [...done, 'board'],
          skipped: saved.ok ? knownSteps(saved.value.skipped) : skipped,
          boardKey,
        });
      } else {
        setPhase({ kind: 'wizard', done, skipped, boardKey });
      }
    };
    run().catch(() => {
      // Aborted on unmount or input change: ignore. Anything else (a malformed 200) is an error.
      if (!stale()) setPhase({ kind: 'error' });
    });
    return () => controller.abort();
  }, [phase.kind, authStatus, role, signedInName, userId, attempt]);

  if (phase.kind === 'loading') return <p role="status">Loading</p>;
  if (phase.kind === 'redirect') return <Navigate to="/login" replace />;
  if (phase.kind === 'to-board') {
    return <Navigate to={`/b/${encodeURIComponent(phase.key)}/board`} replace />;
  }
  if (phase.kind === 'wizard') {
    return (
      <Wizard
        initial={{ done: phase.done, skipped: phase.skipped }}
        boardKey={phase.boardKey}
        onFinished={(key, modelSkipped) =>
          setPhase(
            key !== undefined
              ? { kind: 'to-board', key }
              : { kind: 'complete', displayName: signedInName, modelSkipped },
          )
        }
      />
    );
  }
  if (phase.kind === 'error') {
    return (
      <section>
        <StepHeading focusOnMount>Set up Anson</StepHeading>
        <p role="alert">The setup status could not be checked.</p>
        <button
          type="button"
          onClick={() => {
            setPhase({ kind: 'loading' });
            setAttempt((value) => value + 1);
          }}
        >
          Try again
        </button>
      </section>
    );
  }
  if (phase.kind === 'no-session') {
    return (
      <section>
        <StepHeading focusOnMount>Admin account created</StepHeading>
        <p role="alert">Your account was created, but the session could not be loaded.</p>
        <p>
          <Link to="/login">Sign in</Link>
        </p>
      </section>
    );
  }
  if (phase.kind === 'complete') {
    return (
      <section>
        <WizardProgress current="complete" done={['admin']} />
        <SetupComplete displayName={phase.displayName} modelSkipped={phase.modelSkipped === true} />
      </section>
    );
  }
  return <AdminStep onCreated={setPhase} />;
}

function AdminStep({ onCreated }: { onCreated: (phase: Phase) => void }): ReactNode {
  const formId = useId().replace(/:/g, '');
  const { refresh } = useAuth();
  const { announce } = useAnnouncer();
  const begin = useLatest();
  const [form, { formRef, summaryRef }] = useFormProblems(formId);
  const [busy, setBusy] = useState(false);

  const onSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const element = event.currentTarget;
    const data = new FormData(element);
    // Read once from the DOM: the setup code and password are never kept in state or storage.
    const code = formText(data, 'code').trim();
    const displayName = formText(data, 'displayName').trim();
    const username = formText(data, 'username').trim();
    const email = formText(data, 'email').trim();
    const password = formText(data, 'password');
    const missing: FieldProblem[] = [];
    if (!code) missing.push({ name: 'code', message: CODE_MESSAGE });
    if (!displayName || displayName.length > 200)
      missing.push({ name: 'displayName', message: DISPLAY_NAME_MESSAGE });
    if (!usernameOk(username)) missing.push({ name: 'username', message: USERNAME_MESSAGE });
    if (!emailOk(email)) missing.push({ name: 'email', message: EMAIL_MESSAGE });
    if (!passwordLengthOk(password)) missing.push({ name: 'password', message: PASSWORD_MESSAGE });
    if (missing.length > 0) {
      form.fail(missing);
      return;
    }
    form.clear();
    setBusy(true);
    announce('Creating the admin account');
    const current = begin();
    const body: Record<string, string> = { code, displayName, username, password };
    if (email) body.email = email;
    const result = await api.post<CreatedBody>('/api/setup/admin', body);
    if (!current()) return;
    setBusy(false);
    const passwordField = element.elements.namedItem('password');
    if (passwordField instanceof HTMLInputElement) passwordField.value = '';
    if (result.ok) {
      const created = result.value;
      api.setCsrfToken(created.csrfToken);
      const signedIn = await refresh();
      if (!current()) return;
      if (!signedIn) {
        onCreated({ kind: 'no-session' });
        return;
      }
      const step = visibleStep(created.wizard.done, created.wizard.skipped);
      onCreated(
        step === 'complete'
          ? { kind: 'complete', displayName: created.user.displayName ?? displayName }
          : { kind: 'wizard', done: created.wizard.done, skipped: created.wizard.skipped },
      );
      return;
    }
    const error = result.error;
    if (error.code === 'not_found') {
      onCreated({ kind: 'redirect' }); // setup is already done
    } else if (error.code === 'forbidden') {
      const field = element.elements.namedItem('code');
      if (field instanceof HTMLInputElement) field.value = '';
      form.fail([{ name: 'code', message: WRONG_CODE_MESSAGE }]);
    } else if (error.code === 'rate_limited') {
      form.fail([], retryMessage(error.retryAfterMs));
    } else if (error.code === 'validation_failed') {
      const list: FieldProblem[] = [];
      for (const item of error.fields ?? []) {
        const problem = serverProblem(item.path, item.message);
        if (problem && !list.some((p) => p.name === problem.name)) list.push(problem);
      }
      form.fail(list, list.length === 0 ? 'The details are not valid.' : undefined);
    } else {
      form.fail([], 'Could not create the account. Try again.');
    }
  };

  return (
    <section>
      <WizardProgress current="admin" done={[]} />
      <StepHeading>Set up Anson</StepHeading>
      <p>Create the admin account. The setup code is printed in the server console at start.</p>
      <form
        ref={formRef}
        className="auth-form"
        noValidate
        onSubmit={(event) => void onSubmit(event)}
        aria-busy={busy}
      >
        <ErrorSummary
          formId={formId}
          problems={form.problems}
          general={form.general}
          extra={form.extra}
          summaryRef={summaryRef}
        />
        <TextField
          formId={formId}
          name="code"
          label="Setup code"
          autoComplete="off"
          hint="Looks like XXXX-XXXX."
          error={errorFor(form.problems, 'code')}
        />
        <TextField
          formId={formId}
          name="displayName"
          label="Display name"
          autoComplete="name"
          maxLength={200}
          error={errorFor(form.problems, 'displayName')}
        />
        <TextField
          formId={formId}
          name="username"
          label="Username"
          autoComplete="username"
          hint="3 to 32 letters, numbers, dots, dashes or underscores."
          error={errorFor(form.problems, 'username')}
        />
        <TextField
          formId={formId}
          name="email"
          label="Email (optional)"
          type="email"
          autoComplete="email"
          required={false}
          error={errorFor(form.problems, 'email')}
        />
        <TextField
          formId={formId}
          name="password"
          label="Password"
          type="password"
          autoComplete="new-password"
          hint="10 to 128 characters."
          error={errorFor(form.problems, 'password')}
        />
        <button type="submit" disabled={busy}>
          {busy ? 'Creating account' : 'Create admin account'}
        </button>
      </form>
    </section>
  );
}
