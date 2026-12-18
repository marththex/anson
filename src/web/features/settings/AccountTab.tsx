import { useCallback, useEffect, useId, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { api, useLatest } from '../../api/client.js';
import type { CommandError } from '../../../shared/index.js';
import { useAuth } from '../../app/auth.js';
import type { SessionUser } from '../../app/auth.js';
import { useAnnouncer } from '../../components/Announcer.js';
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
  usernameOk,
  useFormProblems,
} from '../../components/FormParts.js';
import type { FieldProblem } from '../../components/FormParts.js';
import { ConfirmDialog } from '../../components/ModalDialog.js';

interface SessionRow {
  id: string;
  createdAt: string;
  idleExpiresAt: string;
  expiresAt: string;
  current: boolean;
}

const PATH_MESSAGES: Record<string, string> = {
  displayName: 'Enter a name of up to 200 characters.',
  username: USERNAME_MESSAGE,
  email: EMAIL_MESSAGE,
  currentPassword: 'The current password is wrong.',
  newPassword: PASSWORD_MESSAGE,
};

/** Maps 422 field paths to messages; unknown paths are dropped (the caller adds a general one). */
function mapFields(error: CommandError): FieldProblem[] {
  const list: FieldProblem[] = [];
  for (const item of error.fields ?? []) {
    const name = item.path.split('.')[0] ?? '';
    let message = PATH_MESSAGES[name];
    if (message === undefined) continue;
    if (item.message === 'Already in use.') {
      if (name === 'username') message = 'That username is already taken.';
      if (name === 'email') message = 'That email is already in use.';
    }
    if (!list.some((p) => p.name === name)) list.push({ name, message });
  }
  return list;
}

function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function ProfileForm({ user }: { user: SessionUser }): ReactNode {
  const formId = useId().replace(/:/g, '');
  const { refresh } = useAuth();
  const { announce } = useAnnouncer();
  const begin = useLatest();
  const [form, { formRef, summaryRef }] = useFormProblems(formId);
  const [busy, setBusy] = useState(false);

  const onSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    const displayName = formText(data, 'displayName').trim();
    const username = formText(data, 'username').trim().toLowerCase();
    const email = formText(data, 'email').trim();
    const missing: FieldProblem[] = [];
    if (!displayName) missing.push({ name: 'displayName', message: 'Enter your name.' });
    if (!usernameOk(username)) missing.push({ name: 'username', message: USERNAME_MESSAGE });
    if (!emailOk(email)) missing.push({ name: 'email', message: EMAIL_MESSAGE });
    if (missing.length > 0) {
      form.fail(missing);
      return;
    }
    const body: Record<string, string | null> = {};
    if (displayName !== (user.displayName ?? '')) body.displayName = displayName;
    if (username !== (user.username ?? '')) body.username = username;
    if (email !== (user.email ?? '')) body.email = email === '' ? null : email;
    form.clear();
    if (Object.keys(body).length === 0) {
      announce('Nothing to change');
      return;
    }
    setBusy(true);
    const current = begin();
    const result = await api.request('PATCH', '/api/auth/account', { body });
    if (!current()) return;
    setBusy(false);
    if (result.ok) {
      announce('Account saved');
      await refresh();
      return;
    }
    const { code, retryAfterMs } = result.error;
    if (code === 'validation_failed') {
      const list = mapFields(result.error);
      form.fail(list, list.length === 0 ? 'The details are not valid.' : undefined);
    } else if (code === 'rate_limited') form.fail([], retryMessage(retryAfterMs));
    else form.fail([], 'Could not save the account. Try again.');
  };

  return (
    <section aria-labelledby={`${formId}-h`}>
      <h2 id={`${formId}-h`}>Profile</h2>
      <form
        key={`${user.displayName}|${user.username}|${user.email}`}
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
          summaryRef={summaryRef}
        />
        <TextField
          formId={formId}
          name="displayName"
          label="Display name"
          autoComplete="name"
          maxLength={200}
          defaultValue={user.displayName ?? ''}
          error={errorFor(form.problems, 'displayName')}
        />
        <TextField
          formId={formId}
          name="username"
          label="Username"
          autoComplete="username"
          defaultValue={user.username ?? ''}
          error={errorFor(form.problems, 'username')}
        />
        <TextField
          formId={formId}
          name="email"
          label="Email (optional)"
          type="email"
          autoComplete="email"
          required={false}
          defaultValue={user.email ?? ''}
          error={errorFor(form.problems, 'email')}
        />
        <button type="submit" disabled={busy}>
          Save account
        </button>
      </form>
    </section>
  );
}

function PasswordForm({ onChanged }: { onChanged: () => void }): ReactNode {
  const formId = useId().replace(/:/g, '');
  const { announce } = useAnnouncer();
  const begin = useLatest();
  const [form, { formRef, summaryRef }] = useFormProblems(formId);
  const [busy, setBusy] = useState(false);

  const onSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const element = event.currentTarget;
    const data = new FormData(element);
    const currentPassword = formText(data, 'currentPassword');
    const newPassword = formText(data, 'newPassword');
    const confirm = formText(data, 'confirm');
    const missing: FieldProblem[] = [];
    if (!currentPassword)
      missing.push({ name: 'currentPassword', message: 'Enter your current password.' });
    if (!passwordLengthOk(newPassword))
      missing.push({ name: 'newPassword', message: PASSWORD_MESSAGE });
    else if (newPassword !== confirm)
      missing.push({ name: 'confirm', message: 'The two new passwords do not match.' });
    if (missing.length > 0) {
      form.fail(missing);
      return;
    }
    form.clear();
    setBusy(true);
    const current = begin();
    const result = await api.post<{ otherSessionsRevoked?: number }>('/api/auth/password', {
      currentPassword,
      newPassword,
    });
    if (!current()) return;
    setBusy(false);
    // Never keep typed passwords around after a submit.
    for (const name of ['currentPassword', 'newPassword', 'confirm']) {
      const field = element.elements.namedItem(name);
      if (field instanceof HTMLInputElement) field.value = '';
    }
    if (result.ok) {
      onChanged();
      const count = result.value?.otherSessionsRevoked ?? 0;
      announce(
        count > 0
          ? `Password changed. ${count} other ${count === 1 ? 'session was' : 'sessions were'} signed out.`
          : 'Password changed',
      );
      return;
    }
    const { code, retryAfterMs } = result.error;
    if (code === 'validation_failed') {
      const list = mapFields(result.error);
      form.fail(list, list.length === 0 ? 'The password could not be changed.' : undefined);
    } else if (code === 'rate_limited') form.fail([], retryMessage(retryAfterMs));
    else if (code === 'invalid_state')
      form.fail([], 'Your password was changed somewhere else. Try again.');
    else form.fail([], 'Could not change the password. Try again.');
  };

  return (
    <section aria-labelledby={`${formId}-h`}>
      <h2 id={`${formId}-h`}>Change password</h2>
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
          summaryRef={summaryRef}
        />
        <TextField
          formId={formId}
          name="currentPassword"
          label="Current password"
          type="password"
          autoComplete="current-password"
          error={errorFor(form.problems, 'currentPassword')}
        />
        <TextField
          formId={formId}
          name="newPassword"
          label="New password"
          type="password"
          autoComplete="new-password"
          hint="10 to 128 characters. Your other sessions are signed out."
          error={errorFor(form.problems, 'newPassword')}
        />
        <TextField
          formId={formId}
          name="confirm"
          label="Confirm new password"
          type="password"
          autoComplete="new-password"
          error={errorFor(form.problems, 'confirm')}
        />
        <button type="submit" disabled={busy}>
          Change password
        </button>
      </form>
    </section>
  );
}

type SessionsState =
  { status: 'loading' } | { status: 'error' } | { status: 'ready'; sessions: SessionRow[] };

function SessionsList({ reloadKey }: { reloadKey: number }): ReactNode {
  const { refresh } = useAuth();
  const { announce } = useAnnouncer();
  const begin = useLatest();
  const [state, setState] = useState<SessionsState>({ status: 'loading' });
  const [confirming, setConfirming] = useState<SessionRow | undefined>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();

  const fetchSessions = useCallback(
    async (signal?: AbortSignal): Promise<SessionsState | undefined> => {
      try {
        const result = await api.get<{ sessions: SessionRow[] }>('/api/auth/sessions', signal);
        if (result.ok && Array.isArray(result.value?.sessions)) {
          return { status: 'ready', sessions: result.value.sessions };
        }
        return { status: 'error' };
      } catch {
        return undefined; // aborted on unmount
      }
    },
    [],
  );

  const load = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      const current = begin();
      const next = await fetchSessions(signal);
      if (next && current()) setState(next);
    },
    [begin, fetchSessions],
  );

  useEffect(() => {
    const controller = new AbortController();
    const current = begin();
    void fetchSessions(controller.signal).then((next) => {
      if (next && current()) setState(next);
    });
    return () => controller.abort();
    // `reloadKey` re-reads the list after a password change revoked other sessions.
  }, [begin, fetchSessions, reloadKey]);

  const revoke = async (row: SessionRow): Promise<void> => {
    setBusy(true);
    setProblem(undefined);
    const current = begin();
    const result = await api.post(`/api/auth/sessions/${encodeURIComponent(row.id)}/revoke`);
    if (!current()) return;
    setBusy(false);
    setConfirming(undefined);
    if (result.ok) {
      announce(row.current ? 'Signed out' : 'Session revoked');
      // Revoking this browser's own session signs it out: the session read shows that.
      if (row.current) await refresh();
      else await load();
    } else if (result.error.code === 'not_found') {
      setProblem('That session had already ended.');
      await load();
    } else setProblem('Could not revoke the session. Try again.');
  };

  return (
    <section aria-labelledby="sessions-h">
      <h2 id="sessions-h">Sessions</h2>
      {problem ? <p role="alert">{problem}</p> : null}
      {state.status === 'loading' ? <p role="status">Loading sessions</p> : null}
      {state.status === 'error' ? (
        <p role="alert">
          Could not load your sessions.{' '}
          <button type="button" onClick={() => void load()}>
            Retry
          </button>
        </p>
      ) : null}
      {state.status === 'ready' ? (
        <ul>
          {state.sessions.map((row) => (
            <li key={row.id}>
              Started {formatTime(row.createdAt)}, expires {formatTime(row.expiresAt)}
              {row.current ? ' (this session)' : ''}{' '}
              <button
                type="button"
                disabled={busy}
                aria-label={`Revoke session started ${formatTime(row.createdAt)}${row.current ? ' (this session)' : ''}`}
                onClick={() => setConfirming(row)}
              >
                Revoke
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {confirming ? (
        <ConfirmDialog
          title="Revoke this session?"
          message={
            confirming.current
              ? 'This is the session you are using. You will be signed out.'
              : 'That browser will be signed out.'
          }
          confirmLabel="Revoke session"
          busy={busy}
          onConfirm={() => void revoke(confirming)}
          onCancel={() => setConfirming(undefined)}
        />
      ) : null}
    </section>
  );
}

export function AccountTab({ user }: { user: SessionUser }): ReactNode {
  const [reloadKey, setReloadKey] = useState(0);
  return (
    <div>
      <ProfileForm user={user} />
      <PasswordForm onChanged={() => setReloadKey((n) => n + 1)} />
      <SessionsList reloadKey={reloadKey} />
    </div>
  );
}
