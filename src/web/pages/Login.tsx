import { useId, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router';
import { api, useLatest } from '../api/client.js';
import { useAuth } from '../app/auth.js';
import { useAnnouncer } from '../components/Announcer.js';
import {
  ErrorSummary,
  TextField,
  errorFor,
  formText,
  retryMessage,
  useFormProblems,
} from '../components/FormParts.js';
import type { FieldProblem } from '../components/FormParts.js';

function hasUnsafeCharacter(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f || ch === '\\' || /\s/.test(ch)) return true;
  }
  return false;
}

/**
 * Post-login target. Fails closed to `/`: the raw value must be a single-slash path with no
 * control, whitespace or backslash characters, and the parsed URL must stay on this origin.
 * The returned string is rebuilt from the parsed URL, never the raw input.
 */
export function safeNext(raw: string | null): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || hasUnsafeCharacter(raw)) return '/';
  try {
    const url = new URL(raw, window.location.origin);
    if (url.origin !== window.location.origin) return '/';
    const target = url.pathname + url.search + url.hash;
    // Dot segments can normalise to a protocol-relative path such as `//evil.com`.
    return target.startsWith('//') || target.includes('\\') ? '/' : target;
  } catch {
    return '/';
  }
}

export function Login(): ReactNode {
  const formId = useId().replace(/:/g, '');
  const { state, refresh } = useAuth();
  const { announce } = useAnnouncer();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const begin = useLatest();
  const [form, { formRef, summaryRef }] = useFormProblems(formId);
  const [busy, setBusy] = useState(false);

  const next = safeNext(params.get('next'));
  if (state.status === 'signed-in') return <Navigate to={next} replace />;

  const onSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const element = event.currentTarget;
    const data = new FormData(element);
    const username = formText(data, 'username').trim();
    const password = formText(data, 'password');
    const missing: FieldProblem[] = [];
    if (!username) missing.push({ name: 'username', message: 'Enter your username or email.' });
    if (!password) missing.push({ name: 'password', message: 'Enter your password.' });
    if (missing.length > 0) {
      form.fail(missing);
      return;
    }
    form.clear();
    setBusy(true);
    announce('Signing in');
    const current = begin();
    const result = await api.post('/api/auth/login', { username, password });
    if (!current()) return;
    setBusy(false);
    // Never keep the password around after submit.
    const field = element.elements.namedItem('password');
    if (field instanceof HTMLInputElement) field.value = '';
    if (result.ok) {
      const signedIn = await refresh();
      if (!current()) return;
      if (signedIn) void navigate(next, { replace: true });
      else form.fail([], 'Signed in, but the session could not be loaded. Try again.');
      return;
    }
    const { code, retryAfterMs } = result.error;
    if (code === 'rate_limited') form.fail([], retryMessage(retryAfterMs));
    else if (code === 'unauthenticated' || code === 'validation_failed')
      form.fail([], 'Wrong username or password.');
    else form.fail([], 'Could not sign in. Try again.');
  };

  return (
    <section>
      <h1>Sign in</h1>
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
          name="username"
          label="Username or email"
          autoComplete="username"
          error={errorFor(form.problems, 'username')}
        />
        <TextField
          formId={formId}
          name="password"
          label="Password"
          type="password"
          autoComplete="current-password"
          error={errorFor(form.problems, 'password')}
        />
        <button type="submit" disabled={busy}>
          {busy ? 'Signing in' : 'Sign in'}
        </button>
      </form>
    </section>
  );
}
