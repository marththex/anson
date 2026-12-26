import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { useAuth } from '../../app/auth.js';
import { Markdown } from '../../components/Markdown.js';
import { useMounted } from '../backlog/useMounted.js';
import { errorText, formatWhen } from './itemApi.js';
import type { CommentView, ItemCommands, ItemDetail } from './itemApi.js';

export interface CommentsProps {
  item: ItemDetail;
  commands: ItemCommands;
  /** Viewers (and archived items) cannot comment. */
  readOnly: boolean;
  /** The board role: owners may remove any comment. */
  role: string;
}

interface Conflict {
  theirs: string;
  version: number;
}

function CommentRow({
  comment,
  commands,
  readOnly,
  canEdit,
  canRemove,
}: {
  comment: CommentView;
  commands: ItemCommands;
  readOnly: boolean;
  canEdit: boolean;
  canRemove: boolean;
}): ReactNode {
  const mounted = useMounted();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | undefined>(undefined);
  const [conflict, setConflict] = useState<Conflict | undefined>(undefined);

  if (comment.archived) {
    return (
      <li className="comment comment-removed">
        <p>
          Comment by {comment.author.displayName} removed
          {comment.archivedBy ? ` by ${comment.archivedBy.displayName}` : ''}
          {comment.archivedAt ? ` on ${formatWhen(comment.archivedAt)}` : ''}. Its text stays in the
          history.
        </p>
      </li>
    );
  }

  const save = async (version?: number): Promise<void> => {
    const body = text.trim();
    if (body === '') {
      setError('A comment cannot be empty.');
      return;
    }
    setError(undefined);
    const result = await commands.run(
      'comment.edit',
      (v) => ({ commentId: comment.id, expectedVersion: v, body }),
      version ?? comment.version,
    );
    if (!mounted.current) return;
    if (result.ok) {
      setEditing(false);
      setConflict(undefined);
      return;
    }
    if (result.error.code === 'version_conflict') {
      const current = result.error.current as { body?: unknown; version?: unknown } | undefined;
      setConflict({
        theirs: typeof current?.body === 'string' ? current.body : '',
        version: typeof current?.version === 'number' ? current.version : comment.version,
      });
      return;
    }
    setError(errorText(result.error));
  };

  const remove = async (): Promise<void> => {
    setError(undefined);
    const result = await commands.run(
      'comment.archive',
      (v) => ({
        commentId: comment.id,
        expectedVersion: v,
      }),
      comment.version,
    );
    if (mounted.current && !result.ok) setError(errorText(result.error));
  };

  return (
    <li className="comment">
      <p className="comment-meta">
        <strong>{comment.author.displayName}</strong>
        {comment.author.kind === 'anson' ? (
          <span className="anson-assignee">Anson</span>
        ) : null}{' '}
        <time dateTime={comment.createdAt}>{formatWhen(comment.createdAt)}</time>
        {comment.editedAt ? ' (edited)' : ''}
      </p>
      {editing ? (
        <div>
          <label htmlFor={`edit-${comment.id}`}>Edit comment</label>
          <textarea
            id={`edit-${comment.id}`}
            rows={4}
            value={text}
            ref={(el) => {
              if (el && document.activeElement === document.body) el.focus();
            }}
            onChange={(e) => setText(e.target.value)}
          />
          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}
          {conflict ? (
            <div role="group" aria-label="Conflict in comment" className="item-conflict">
              <p role="alert">
                This comment was changed by someone else. Their version: {conflict.theirs}. Your
                version: {text}
              </p>
              <div className="dialog-actions">
                <button
                  type="button"
                  onClick={() => {
                    setText(conflict.theirs);
                    setConflict(undefined);
                  }}
                >
                  Use theirs
                </button>
                <button type="button" onClick={() => void save(conflict.version)}>
                  Use mine
                </button>
              </div>
            </div>
          ) : null}
          <div className="dialog-actions">
            <button type="button" disabled={conflict !== undefined} onClick={() => void save()}>
              Save comment
            </button>
            <button
              type="button"
              onClick={() => {
                setEditing(false);
                setConflict(undefined);
                setError(undefined);
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <>
          <Markdown source={comment.body ?? ''} />
          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}
          {readOnly ? null : (
            <p className="comment-actions">
              {canEdit ? (
                <button
                  type="button"
                  aria-label={`Edit comment by ${comment.author.displayName}`}
                  onClick={() => {
                    setText(comment.body ?? '');
                    setEditing(true);
                  }}
                >
                  Edit
                </button>
              ) : null}
              {canRemove ? (
                <button
                  type="button"
                  aria-label={`Remove comment by ${comment.author.displayName}`}
                  onClick={() => void remove()}
                >
                  Remove
                </button>
              ) : null}
            </p>
          )}
        </>
      )}
    </li>
  );
}

/** Comments, oldest first (the latest 50), with add, edit by the author and remove (REQ-ITM-05). */
export function Comments({ item, commands, readOnly, role }: CommentsProps): ReactNode {
  const id = useId();
  const { state } = useAuth();
  const me = state.status === 'signed-in' ? state.user.id : undefined;
  const mounted = useMounted();
  const [body, setBody] = useState('');
  const [error, setError] = useState<string | undefined>(undefined);

  const add = async (): Promise<void> => {
    const text = body.trim();
    if (text === '') {
      setError('Write a comment first.');
      return;
    }
    setError(undefined);
    const result = await commands.run('comment.add', () => ({ itemId: item.id, body: text }));
    if (!mounted.current) return;
    if (result.ok) setBody('');
    else setError(errorText(result.error));
  };

  return (
    <section aria-labelledby={`${id}-h`} className="item-section">
      <h3 id={`${id}-h`}>
        Comments <span className="item-count">({item.commentCount})</span>
      </h3>
      {item.commentCount > item.comments.length ? (
        <p>
          Showing the latest {item.comments.length} of {item.commentCount} comments.
        </p>
      ) : null}
      {item.comments.length === 0 ? <p>No comments yet.</p> : null}
      <ul className="comment-list">
        {item.comments.map((c) => (
          <CommentRow
            key={c.id}
            comment={c}
            commands={commands}
            readOnly={readOnly}
            canEdit={c.author.id === me}
            canRemove={c.author.id === me || role === 'owner'}
          />
        ))}
      </ul>
      {readOnly ? null : (
        <div className="comment-add">
          <label htmlFor={`${id}-new`}>Add a comment</label>
          <textarea
            id={`${id}-new`}
            rows={3}
            value={body}
            onChange={(e) => setBody(e.target.value)}
          />
          {error ? (
            <p className="form-error" role="alert">
              {error}
            </p>
          ) : null}
          <button type="button" onClick={() => void add()}>
            Add comment
          </button>
        </div>
      )}
    </section>
  );
}
