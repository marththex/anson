import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode, Ref } from 'react';

export interface FieldProblem {
  /** Field name (matches the input `name`). */
  name: string;
  message: string;
}

export function fieldId(formId: string, name: string): string {
  return `${formId}-${name}`;
}

/** Summary of problems; each entry links to its field. Focus it when it appears. */
export function ErrorSummary({
  formId,
  problems,
  general,
  extra,
  summaryRef,
}: {
  formId: string;
  problems: FieldProblem[];
  general?: string | undefined;
  extra?: ReactNode;
  summaryRef: Ref<HTMLDivElement>;
}): ReactNode {
  const visible = problems.length > 0 || Boolean(general);
  return (
    <div
      ref={summaryRef}
      tabIndex={-1}
      className="form-errors"
      role="alert"
      id={`${formId}-errors`}
      hidden={!visible}
    >
      {visible ? (
        <>
          <p>
            <strong>{general ?? 'Fix these problems and try again.'}</strong>
          </p>
          {extra}
          {problems.length > 0 ? (
            <ul>
              {problems.map((problem) => (
                <li key={problem.name}>
                  <a
                    href={`#${fieldId(formId, problem.name)}`}
                    onClick={(event) => {
                      event.preventDefault();
                      document.getElementById(fieldId(formId, problem.name))?.focus();
                    }}
                  >
                    {problem.message}
                  </a>
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/** A labelled input. Uncontrolled so a password never sits in React state. */
export function TextField({
  formId,
  name,
  label,
  type = 'text',
  autoComplete,
  hint,
  error,
  required = true,
  maxLength,
  defaultValue,
}: {
  formId: string;
  name: string;
  label: string;
  type?: 'text' | 'email' | 'password';
  autoComplete?: string;
  hint?: string;
  error?: string | undefined;
  required?: boolean;
  maxLength?: number;
  defaultValue?: string;
}): ReactNode {
  const id = fieldId(formId, name);
  const describedBy =
    [hint ? `${id}-hint` : '', error ? `${id}-error` : ''].filter(Boolean).join(' ') || undefined;
  return (
    <div className="form-field">
      <label htmlFor={id}>{label}</label>
      {hint ? (
        <p id={`${id}-hint`} className="form-hint">
          {hint}
        </p>
      ) : null}
      <input
        id={id}
        name={name}
        type={type}
        autoComplete={autoComplete}
        required={required}
        maxLength={maxLength}
        defaultValue={defaultValue}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
      />
      {error ? (
        <p id={`${id}-error`} className="form-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** Focuses the first invalid field, else the summary. */
export function focusFirstProblem(
  form: HTMLFormElement | null,
  formId: string,
  problems: FieldProblem[],
  summary: HTMLElement | null,
): void {
  const first = problems[0];
  const input = first ? form?.querySelector<HTMLElement>(`#${fieldId(formId, first.name)}`) : null;
  (input ?? summary)?.focus();
}

export function retryMessage(retryAfterMs: number | undefined): string {
  if (!retryAfterMs || retryAfterMs <= 0) return 'Too many attempts. Try again later.';
  const minutes = Math.ceil(retryAfterMs / 60000);
  return `Too many attempts. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
}

/** Reads a text field from submitted form data (file inputs count as empty). */
export function formText(data: FormData, name: string): string {
  const value = data.get(name);
  return typeof value === 'string' ? value : '';
}

export const PASSWORD_MESSAGE = 'The password must be 10 to 128 characters.';
export const USERNAME_MESSAGE = 'Use 3 to 32 letters, numbers, dots, dashes or underscores.';
export const EMAIL_MESSAGE = 'Enter a valid email address.';

/** The server counts code points, not UTF-16 units. */
export function passwordLengthOk(password: string): boolean {
  const length = [...password].length;
  return length >= 10 && length <= 128;
}

export function usernameOk(username: string): boolean {
  return /^[a-z0-9._-]{3,32}$/.test(username.trim().toLowerCase());
}

export function emailOk(email: string): boolean {
  return email === '' || (email.length <= 320 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
}

/** Problems, summary and focus handling shared by the public forms. */
export function useFormProblems(formId: string): [
  {
    problems: FieldProblem[];
    general: string | undefined;
    extra: ReactNode;
    fail: (list: FieldProblem[], message?: string, extra?: ReactNode) => void;
    clear: () => void;
  },
  { formRef: Ref<HTMLFormElement>; summaryRef: Ref<HTMLDivElement> },
] {
  const formRef = useRef<HTMLFormElement>(null);
  const summaryRef = useRef<HTMLDivElement>(null);
  const pending = useRef<FieldProblem[]>([]);
  const [problems, setProblems] = useState<FieldProblem[]>([]);
  const [general, setGeneral] = useState<string | undefined>();
  const [extra, setExtra] = useState<ReactNode>(null);
  const [tick, setTick] = useState(0);

  const fail = useCallback((list: FieldProblem[], message?: string, more?: ReactNode): void => {
    pending.current = list;
    setProblems(list);
    setGeneral(message);
    setExtra(more ?? null);
    setTick((value) => value + 1);
  }, []);
  const clear = useCallback((): void => {
    setProblems([]);
    setGeneral(undefined);
    setExtra(null);
  }, []);

  // Runs after the commit that shows the summary, so the target is focusable.
  useEffect(() => {
    if (tick > 0) focusFirstProblem(formRef.current, formId, pending.current, summaryRef.current);
  }, [tick, formId]);

  return [
    { problems, general, extra, fail, clear },
    { formRef, summaryRef },
  ];
}

export function errorFor(problems: FieldProblem[], name: string): string | undefined {
  return problems.find((problem) => problem.name === name)?.message;
}
