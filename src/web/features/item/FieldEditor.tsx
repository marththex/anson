import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { err } from '../../../shared/index.js';
import type { CommandError, Result } from '../../../shared/index.js';
import { Markdown } from '../../components/Markdown.js';
import { useMounted } from '../backlog/useMounted.js';
import { sameText, useServerDraft } from '../backlog/useServerDraft.js';
import { describedBy } from '../boards/Field.js';
import { errorText } from './itemApi.js';

export interface SelectOption {
  value: string;
  label: string;
}

export type Commit = (text: string, version?: number) => Promise<Result<unknown, CommandError>>;

interface Conflict {
  /** `error.current`: their values, read again on each render so labels can follow the item. */
  current: Record<string, unknown>;
  version: number;
}

export interface Theirs {
  /** The field text for their value. */
  text: string;
  /** What to show the person. */
  label: string;
  /** Their value cannot be shown or adopted yet (its name is still being read). */
  pending?: boolean;
  /** Reads what is missing again (shown as a Retry button while `pending`). */
  retry?: () => void;
}

export interface FieldEditorProps {
  name: string;
  label: string;
  /** The server's value as the field text. */
  server: string;
  /** What to show for a read-only field (defaults to the text). */
  display?: string;
  control: 'input' | 'textarea' | 'select';
  options?: readonly SelectOption[];
  readOnly: boolean;
  hint?: string;
  same?: (a: string, b: string) => boolean;
  /** Sends the text; undefined version means the latest known. */
  commit: Commit;
  /** Their value from `error.current`, as field text and as shown text. */
  theirs: (current: Record<string, unknown>) => Theirs;
  /** Shown text for a field text (a user id becomes a name). Defaults to the text. */
  show?: (text: string) => string;
  /** Registers each save so closing the drawer can wait for it. */
  track?: (save: Promise<boolean>) => void;
  /** Says whether this field holds text that failed to save (an error or a conflict is open). */
  markUnsaved?: (field: string, unsaved: boolean) => void;
  markdown?: boolean;
  onSaved?: () => void;
}

/**
 * One edit-on-blur field. The text is saved on blur (and Enter for single lines). A failed save
 * keeps the text and says why; a `version_conflict` shows both values with "Use theirs" and
 * "Use mine". A field the server changed under unsaved text shows the latest value beside it.
 */
export function FieldEditor(props: FieldEditorProps): ReactNode {
  const { name, label, server, control, readOnly, commit, theirs } = props;
  const id = useId();
  const mounted = useMounted();
  const draft = useServerDraft(server, props.same ?? sameText);
  const [error, setError] = useState<string | undefined>(undefined);
  const [conflict, setConflict] = useState<Conflict | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState(false);
  const shownError = error;
  const shown = props.show ?? ((text: string) => text);
  const area = useRef<HTMLTextAreaElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  /** The text "Use theirs" put in the field: leaving the field with it unchanged sends nothing. */
  const adopted = useRef<string | undefined>(undefined);

  const { markUnsaved } = props;
  // Nothing to keep once the text matches the server again, and nothing after the field is gone.
  useEffect(() => {
    if (!draft.dirty) markUnsaved?.(name, false);
  }, [draft.dirty, markUnsaved, name]);
  useEffect(() => () => markUnsaved?.(name, false), [markUnsaved, name]);

  const send = async (text: string, version?: number): Promise<boolean> => {
    setSaving(true);
    const result = await commit(text, version);
    if (!mounted.current) return result.ok;
    setSaving(false);
    markUnsaved?.(name, !result.ok);
    if (result.ok) {
      adopted.current = undefined;
      setError(undefined);
      setConflict(undefined);
      props.onSaved?.();
      return true;
    }
    if (result.error.code === 'version_conflict') {
      const current = result.error.current;
      const record =
        typeof current === 'object' && current !== null ? (current as Record<string, unknown>) : {};
      setError(undefined);
      setConflict({
        current: record,
        version: typeof record.version === 'number' ? record.version : 0,
      });
      return false;
    }
    setError(errorText(result.error));
    return false;
  };

  const save = (): void => {
    if (conflict !== undefined) {
      // The text is still unsaved: closing the drawer must not drop it.
      markUnsaved?.(name, true);
      props.track?.(Promise.resolve(false));
      return;
    }
    if (saving || !draft.dirty) return;
    if (adopted.current !== undefined && draft.value === adopted.current) return;
    const saved = send(draft.value);
    props.track?.(saved);
    void saved;
  };
  const edit = (text: string): void => {
    adopted.current = undefined;
    draft.setValue(text);
  };

  const their = conflict ? theirs(conflict.current) : undefined;

  if (readOnly) {
    return (
      <div className="form-field item-field-readonly">
        <span className="item-field-label" id={`${id}-label`}>
          {label}
        </span>
        {props.markdown && props.display !== undefined && props.display !== '' ? (
          <Markdown source={props.display} />
        ) : (
          <p aria-labelledby={`${id}-label`}>
            {props.display ?? (server === '' ? 'None' : server)}
          </p>
        )}
      </div>
    );
  }

  const hintId = `${id}-stale`;
  const errorId = `${id}-error`;
  const common = {
    id,
    name,
    'aria-describedby':
      [
        describedBy(id, false, undefined),
        props.hint ? `${id}-hint` : '',
        draft.stale && conflict === undefined ? hintId : '',
        shownError ? errorId : '',
      ]
        .filter(Boolean)
        .join(' ') || undefined,
    'aria-invalid': shownError ? (true as const) : undefined,
    onBlur: save,
  };

  let control_: ReactNode;
  if (control === 'select') {
    control_ = (
      <select {...common} value={draft.value} onChange={(e) => edit(e.target.value)}>
        {(props.options ?? []).map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    );
  } else if (control === 'textarea') {
    control_ = (
      <>
        <textarea
          {...common}
          ref={area}
          hidden={preview}
          rows={6}
          value={draft.value}
          onChange={(e) => edit(e.target.value)}
          onBlur={(e) => {
            // Going to the Preview button is part of editing: nothing is saved yet.
            if (e.relatedTarget === toggle.current) return;
            save();
          }}
        />
        {preview ? (
          <div className="item-preview">
            {draft.value.trim() === '' ? (
              <p>Nothing to preview.</p>
            ) : (
              <Markdown source={draft.value} />
            )}
          </div>
        ) : null}
      </>
    );
  } else {
    control_ = (
      <input
        {...common}
        type="text"
        value={draft.value}
        onChange={(e) => edit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            save();
          }
        }}
      />
    );
  }

  return (
    <div className="form-field item-field" aria-busy={saving}>
      <label htmlFor={id}>{label}</label>
      {props.hint ? (
        <p id={`${id}-hint`} className="form-hint">
          {props.hint}
        </p>
      ) : null}
      {control_}
      {props.markdown ? (
        <button
          type="button"
          ref={toggle}
          aria-pressed={preview}
          onClick={() => setPreview((p) => !p)}
          onBlur={(e) => {
            if (e.relatedTarget !== area.current) save();
          }}
          className="item-preview-toggle"
        >
          Preview
        </button>
      ) : null}
      {draft.stale && conflict === undefined ? (
        <p id={hintId} className="form-hint">
          Changed by someone else. Latest:{' '}
          {shown(draft.server) === '' ? 'empty' : shown(draft.server)}
        </p>
      ) : null}
      {shownError ? (
        <p id={errorId} className="form-error" role="alert">
          {shownError}
        </p>
      ) : null}
      {conflict && their ? (
        <div role="group" aria-label={`Conflict in ${label}`} className="item-conflict">
          <p role="alert">
            {label} was changed by someone else. Their version: {their.label}. Your version:{' '}
            {shown(draft.value) === '' ? 'empty' : shown(draft.value)}
          </p>
          <div className="dialog-actions">
            <button
              type="button"
              aria-disabled={their.pending === true}
              onClick={() => {
                if (their.pending) return;
                adopted.current = their.text;
                draft.setValue(their.text);
                setConflict(undefined);
                markUnsaved?.(name, false);
              }}
            >
              Use theirs
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                const saved = send(draft.value, conflict.version);
                props.track?.(saved);
              }}
            >
              Use mine
            </button>
            {their.pending && their.retry ? (
              <button type="button" onClick={their.retry}>
                Retry
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** A client-side refusal in the shape a failed command has. */
export function refuse(message: string): Result<never, CommandError> {
  return err({ code: 'validation_failed', message });
}
