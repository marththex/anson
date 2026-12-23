import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { useMounted } from '../backlog/useMounted.js';
import { errorText, findItemByKey } from './itemApi.js';
import type { ItemCommands, ItemDetail } from './itemApi.js';

interface LinkKind {
  value: string;
  label: string;
  type: 'blocks' | 'relates' | 'duplicates';
  /** The other item is the `from` end. */
  incoming: boolean;
}

/** Both directions of each link type, with the labels the item list shows (REQ-ITM-04#3). */
const KINDS: readonly LinkKind[] = [
  { value: 'blocks', label: 'blocks', type: 'blocks', incoming: false },
  { value: 'blocked-by', label: 'is blocked by', type: 'blocks', incoming: true },
  { value: 'relates', label: 'relates to', type: 'relates', incoming: false },
  { value: 'duplicates', label: 'duplicates', type: 'duplicates', incoming: false },
  { value: 'duplicated-by', label: 'is duplicated by', type: 'duplicates', incoming: true },
];

export interface LinksSectionProps {
  boardKey: string;
  item: ItemDetail;
  commands: ItemCommands;
  readOnly: boolean;
}

/** Links in both directions with the inverse label, add and remove (REQ-ITM-04). */
export function LinksSection({ boardKey, item, commands, readOnly }: LinksSectionProps): ReactNode {
  const id = useId();
  const mounted = useMounted();
  const location = useLocation();
  const linkState: unknown = location.state;
  const [kind, setKind] = useState('blocks');
  const [target, setTarget] = useState('');
  const [error, setError] = useState<string | undefined>(undefined);
  const [adding, setAdding] = useState(false);

  const add = async (): Promise<void> => {
    const key = target.trim();
    if (key === '') {
      setError('Enter the key of the other item, such as ANS-3.');
      return;
    }
    const chosen = KINDS.find((k) => k.value === kind) ?? KINDS[0];
    if (!chosen) return;
    setError(undefined);
    setAdding(true);
    const found = await findItemByKey(boardKey, key);
    if (!mounted.current) return;
    if (!found.ok || !found.value) {
      setAdding(false);
      setError(found.ok ? `No item ${key.toUpperCase()} on this board.` : errorText(found.error));
      return;
    }
    const other = found.value.id;
    const result = await commands.run('item.link', () => ({
      fromItemId: chosen.incoming ? other : item.id,
      toItemId: chosen.incoming ? item.id : other,
      type: chosen.type,
    }));
    if (!mounted.current) return;
    setAdding(false);
    if (!result.ok) {
      setError(errorText(result.error));
      return;
    }
    setTarget('');
  };

  const remove = async (linkId: string): Promise<void> => {
    setError(undefined);
    const result = await commands.run('item.unlink', () => ({ linkId }));
    if (mounted.current && !result.ok) setError(errorText(result.error));
  };

  return (
    <section aria-labelledby={`${id}-h`} className="item-section">
      <h3 id={`${id}-h`}>Links</h3>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {item.links.length === 0 ? <p>No links.</p> : null}
      <ul className="item-links">
        {item.links.map((l) => (
          <li key={l.id}>
            <span>{l.label}</span>{' '}
            <Link
              to={`/b/${encodeURIComponent(boardKey)}/items/${encodeURIComponent(l.item.key)}${location.search}`}
              state={linkState}
              replace
            >
              <span className="card-key">{l.item.key}</span> {l.item.title}
            </Link>
            {l.item.archived ? <strong> (archived)</strong> : null}
            {readOnly ? null : (
              <button
                type="button"
                aria-label={`Remove link ${l.label} ${l.item.key}`}
                onClick={() => void remove(l.id)}
              >
                Remove
              </button>
            )}
          </li>
        ))}
      </ul>
      {readOnly ? null : (
        <div className="link-add">
          <label htmlFor={`${id}-kind`}>Link type</label>
          <select id={`${id}-kind`} value={kind} onChange={(e) => setKind(e.target.value)}>
            {KINDS.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
          </select>
          <label htmlFor={`${id}-target`}>Other item key</label>
          <input
            id={`${id}-target`}
            type="text"
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void add();
              }
            }}
          />
          <button type="button" aria-disabled={adding} onClick={() => !adding && void add()}>
            Add link
          </button>
        </div>
      )}
    </section>
  );
}
