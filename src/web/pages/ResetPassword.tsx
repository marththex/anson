import { useId, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { api, useLatest } from '../api/client.js';
import { useAuth } from '../app/auth.js';
import { useAnnouncer } from '../components/Announcer.js';
import {
  ErrorSummary,
  PASSWORD_MESSAGE,
  TextField,
  errorFor,
  formText,
  passwordLengthOk,
  retryMessage,
  useFormProblems,
} from '../components/FormParts.js';
import type { FieldProblem } from '../components/FormParts.js';

/** Keyed by token, so a route change between reset links starts clean. */
export function ResetPassword(): ReactNode {
  const { token = '' } = useParams();
  return <ResetPasswordForm key={token} token={token} />;
}

function ResetPasswordForm({ token }: { token: string }): ReactNode {
  const formId = useId().replace(/:/g, '');
  const { refresh } = useAuth();
  const { announce } = useAnnouncer();
  const navigate = useNavigate();
  const begin = useLatest();
  const [form, { formRef, summaryRef }] = useFormProblems(formId);
  const [busy, setBusy] = useState(false);
  const [gone, setGone] = useState(false);

  const onSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const element = event.currentTarget;
    const data = new FormData(element);
    const password = formText(data, 'password');
    const confirm = formText(data, 'confirm');
    const missing: FieldProblem[] = [];
    if (!passwordLengthOk(password)) missing.push({ name: 'password', message: PASSWORD_MESSAGE });
    else if (password !== confirm)
      missing.push({ name: 'confirm', message: 'The two passwords do not match.' });
    if (missing.length > 0) {
      form.fail(missing);
      return;
    }
    form.clear();
    setBusy(true);
    announce('Setting your new password');
    const current = begin();
    // The server body is strict `{password}`: the confirmation is checked here only.
    const result = await api.post(`/api/auth/reset/${encodeURIComponent(token)}`, { password });
    if (!current()) return;
    setBusy(false);
    for (const name of ['password', 'confirm']) {
      const field = element.elements.namedItem(name);
      if (field instanceof HTMLInputElement) field.value = '';
    }
    if (result.ok) {
      const signedIn = await refresh();
      if (!current()) return;
      if (signedIn) void navigate('/', { replace: true });
      else
        form.fail(
          [],
          'Your password was changed, but the session could not be loaded.',
          <p>
            <Link to="/login">Sign in with your new password</Link>
          </p>,
        );
      return;
    }
    const { code, retryAfterMs } = result.error;
    if (code === 'gone') setGone(true);
    else if (code === 'rate_limited') form.fail([], retryMessage(retryAfterMs));
    else if (code === 'validation_failed')
      form.fail([{ name: 'password', message: PASSWORD_MESSAGE }]);
    else form.fail([], 'Could not reset the password. Try again.');
  };

  if (gone) {
    return (
      <section>
        <h1>This link no longer works</h1>
        <p>The reset link has expired or was already used. Ask an admin for a new one.</p>
      </section>
    );
  }

  return (
    <section>
      <h1>Reset password</h1>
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
          name="password"
          label="New password"
          type="password"
          autoComplete="new-password"
          hint="10 to 128 characters."
          error={errorFor(form.problems, 'password')}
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
          {busy ? 'Saving' : 'Set password'}
        </button>
      </form>
    </section>
  );
}
