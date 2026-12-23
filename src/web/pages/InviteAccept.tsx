import { useContext, useEffect, useId, useState } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import type { FormEvent, ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { api, useLatest } from '../api/client.js';
import { useAuth } from '../app/auth.js';
import { useAnnouncer } from '../components/Announcer.js';
import { queryKeys } from '../features/live/queryKeys.js';
import {
  EMAIL_MESSAGE,
  ErrorSummary,
  PASSWORD_MESSAGE,
  TextField,
  errorFor,
  USERNAME_MESSAGE,
  emailOk,
  formText,
  passwordLengthOk,
  retryMessage,
  useFormProblems,
  usernameOk,
} from '../components/FormParts.js';
import type { FieldProblem } from '../components/FormParts.js';

interface BoardInvite {
  key: string;
  name: string;
  role: string;
}

interface InviteInfo {
  invite: { role: string; expiresAt: string; board?: BoardInvite | null };
}

const BOARD_ROLE_NAMES: Record<string, string> = {
  owner: 'an Owner',
  member: 'a Member',
  viewer: 'a Viewer',
};

function boardRoleName(role: string): string {
  return BOARD_ROLE_NAMES[role] ?? 'a member';
}

type Preview =
  | { status: 'loading' }
  | { status: 'gone'; board: boolean }
  | { status: 'error'; message: string }
  | { status: 'ready'; role: string; expiresAt: string; board: BoardInvite | null };

const DISPLAY_NAME_MESSAGE =
  'Enter a display name of up to 200 characters, without control characters.';

/** Page-owned messages: the server text for a bad field is just "Invalid value.". */
const PATH_MESSAGES: Record<string, string> = {
  displayName: DISPLAY_NAME_MESSAGE,
  username: USERNAME_MESSAGE,
  email: EMAIL_MESSAGE,
  password: PASSWORD_MESSAGE,
};

function serverProblem(path: string, message: string): FieldProblem | undefined {
  const name = path.split('.')[0] ?? '';
  const known = PATH_MESSAGES[name];
  if (known === undefined) return undefined;
  if (message === 'Already in use.') {
    if (name === 'username') return { name, message: 'That username is already taken.' };
    if (name === 'email') return { name, message: 'That email is already in use.' };
  }
  return { name, message: known };
}

/** Keyed by token, so a route change between invites starts from a clean state. */
export function InviteAccept(): ReactNode {
  const { token = '' } = useParams();
  return <InviteAcceptForm key={token} token={token} />;
}

function InviteAcceptForm({ token }: { token: string }): ReactNode {
  const formId = useId().replace(/:/g, '');
  const { refresh, state } = useAuth();
  // Absent when the page is rendered without the data layer (public page tests).
  const queryClient = useContext(QueryClientContext);
  const { announce } = useAnnouncer();
  const navigate = useNavigate();
  const begin = useLatest();
  const [form, { formRef, summaryRef }] = useFormProblems(formId);
  const [preview, setPreview] = useState<Preview>({ status: 'loading' });
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [joinProblem, setJoinProblem] = useState<string | undefined>();

  useEffect(() => {
    const controller = new AbortController();
    api.get<InviteInfo>(`/api/invites/${encodeURIComponent(token)}`, controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        if (result.ok) {
          setPreview({
            status: 'ready',
            role: result.value.invite.role,
            expiresAt: result.value.invite.expiresAt,
            board: result.value.invite.board ?? null,
          });
        } else if (result.error.code === 'gone' || result.error.code === 'not_found') {
          setPreview({ status: 'gone', board: false });
        } else if (result.error.code === 'rate_limited') {
          setPreview({ status: 'error', message: retryMessage(result.error.retryAfterMs) });
        } else {
          setPreview({ status: 'error', message: 'The invite could not be checked.' });
        }
      },
      () => undefined, // aborted on unmount or token change
    );
    return () => controller.abort();
  }, [token, attempt]);

  const onSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const element = event.currentTarget;
    const data = new FormData(element);
    const displayName = formText(data, 'displayName').trim();
    const username = formText(data, 'username').trim();
    const email = formText(data, 'email').trim();
    const password = formText(data, 'password');
    const missing: FieldProblem[] = [];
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
    announce('Creating your account');
    const current = begin();
    const body: Record<string, string> = { displayName, username, password };
    if (email) body.email = email;
    const result = await api.post(`/api/invites/${encodeURIComponent(token)}/accept`, body);
    if (!current()) return;
    setBusy(false);
    const field = element.elements.namedItem('password');
    if (field instanceof HTMLInputElement) field.value = '';
    if (result.ok) {
      const signedIn = await refresh();
      if (!current()) return;
      if (signedIn) void navigate('/', { replace: true });
      else
        form.fail(
          [],
          'Your account was created, but the session could not be loaded.',
          <p>
            <Link to="/login">Sign in</Link>
          </p>,
        );
      return;
    }
    const error = result.error;
    if (error.code === 'gone') {
      setPreview({ status: 'gone', board: preview.status === 'ready' && preview.board !== null });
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

  const join = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setJoinProblem(undefined);
    announce('Joining the board');
    const current = begin();
    const result = await api.post<{ board: { key: string; name: string } }>(
      `/api/invites/${encodeURIComponent(token)}/join`,
    );
    if (!current()) return;
    if (result.ok) {
      await queryClient?.invalidateQueries({ queryKey: queryKeys.boardsAll });
      if (!current()) return;
      announce(`Joined ${result.value.board.name}`);
      void navigate(`/b/${encodeURIComponent(result.value.board.key)}/board`, { replace: true });
      return; // stays busy: the page navigates away
    }
    setBusy(false);
    const error = result.error;
    if (error.code === 'gone' || error.code === 'not_found') {
      setPreview({ status: 'gone', board: preview.status === 'ready' && preview.board !== null });
    } else if (error.code === 'invalid_state') {
      setJoinProblem(
        /already a member/i.test(error.message)
          ? 'You are already a member of this board.'
          : 'This invite cannot be used to join a board with your account.',
      );
    } else if (error.code === 'rate_limited') {
      setJoinProblem(retryMessage(error.retryAfterMs));
    } else if (error.code === 'unauthenticated') {
      setJoinProblem('Your session has ended. Sign in, then open this link again.');
    } else {
      setJoinProblem('Could not join the board. Try again.');
    }
  };

  if (preview.status === 'loading') return <p role="status">Loading</p>;
  if (preview.status === 'gone') {
    return (
      <section>
        <h1>This link no longer works</h1>
        <p>
          The invite link has expired or was already used.{' '}
          {preview.board ? 'Ask a board Owner for a new link.' : 'Ask an admin for a new one.'}
        </p>
      </section>
    );
  }
  if (preview.status === 'error') {
    return (
      <section>
        <h1>Accept invite</h1>
        <p role="alert">{preview.message}</p>
        <button
          type="button"
          onClick={() => {
            setPreview({ status: 'loading' });
            setAttempt((value) => value + 1);
          }}
        >
          Try again
        </button>
      </section>
    );
  }

  const board = preview.board;
  if (board !== null && state.status === 'loading') return <p role="status">Loading</p>;
  if (board !== null && state.status === 'signed-in') {
    return (
      <section>
        <h1>Join {board.name}</h1>
        <p>
          You are invited to join {board.name} as {boardRoleName(board.role)}. You will use the
          account you are signed in with. The link expires on{' '}
          {new Date(preview.expiresAt).toLocaleDateString()}.
        </p>
        {joinProblem ? <p role="alert">{joinProblem}</p> : null}
        <button type="button" disabled={busy} onClick={() => void join()}>
          {busy ? 'Joining board' : 'Join board'}
        </button>
      </section>
    );
  }

  return (
    <section>
      <h1>Accept invite</h1>
      {board !== null ? (
        <p>
          You are invited to join {board.name} as {boardRoleName(board.role)}. Create an account to
          join, or <Link to="/login">sign in</Link> and then open this link again.
        </p>
      ) : null}
      <p>
        {board === null
          ? `You are invited as ${preview.role === 'admin' ? 'an admin' : 'a user'}. `
          : ''}
        The link expires on {new Date(preview.expiresAt).toLocaleDateString()}.
      </p>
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
          {busy ? 'Creating account' : 'Create account'}
        </button>
      </form>
    </section>
  );
}
