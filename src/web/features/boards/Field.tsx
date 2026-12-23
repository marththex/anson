import type { ReactNode } from 'react';
import { fieldId } from '../../components/FormParts.js';

/** Ids for `aria-describedby`: the hint and the error, when present. */
export function describedBy(
  id: string,
  hint: boolean,
  error: string | undefined,
): string | undefined {
  return (
    [hint ? `${id}-hint` : '', error ? `${id}-error` : ''].filter(Boolean).join(' ') || undefined
  );
}

/** A labelled form field with an optional hint and error; `children` renders the control. */
export function Field({
  formId,
  name,
  label,
  hint,
  error,
  children,
}: {
  formId: string;
  name: string;
  label: string;
  hint?: string;
  error?: string | undefined;
  children: (props: {
    id: string;
    'aria-describedby': string | undefined;
    'aria-invalid': true | undefined;
  }) => ReactNode;
}): ReactNode {
  const id = fieldId(formId, name);
  return (
    <div className="form-field">
      <label htmlFor={id}>{label}</label>
      {hint ? (
        <p id={`${id}-hint`} className="form-hint">
          {hint}
        </p>
      ) : null}
      {children({
        id,
        'aria-describedby': describedBy(id, Boolean(hint), error),
        'aria-invalid': error ? true : undefined,
      })}
      {error ? (
        <p id={`${id}-error`} className="form-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}
