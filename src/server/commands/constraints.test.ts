import { mapPgError } from '../db/sql.js';
import { commandError } from '../../shared/errors.js';
import { DEFAULT_CONSTRAINT_ERRORS, mapConstraintError, scrubError } from './constraints.js';

const pgError = (code: string, constraint?: string): Error =>
  Object.assign(new Error('boom'), { code, constraint });

describe('mapConstraintError', () => {
  it('maps the shared default (the board key) without the constraint name', () => {
    const mapped = mapConstraintError(pgError('23505', 'boards_key_unique'), {});
    expect(mapped).toMatchObject({ code: 'key_taken' });
    expect(JSON.stringify(mapped)).not.toContain('boards_key_unique');
    expect(DEFAULT_CONSTRAINT_ERRORS).toHaveProperty('boards_key_unique');
  });

  it('maps a constraint the command declared, for unique, foreign key and check errors', () => {
    const own = {
      a_fkey: 'invalid_parent',
      b_check: 'validation_failed',
      c_key: 'invalid_state',
    } as const;
    expect(mapConstraintError(pgError('23503', 'a_fkey'), own)).toMatchObject({
      code: 'invalid_parent',
    });
    expect(mapConstraintError(pgError('23514', 'b_check'), own)).toMatchObject({
      code: 'validation_failed',
    });
    expect(mapConstraintError(pgError('23505', 'c_key'), own)).toMatchObject({
      code: 'invalid_state',
    });
  });

  it('lets a command override a default', () => {
    expect(
      mapConstraintError(pgError('23505', 'boards_key_unique'), {
        boards_key_unique: 'invalid_state',
      }),
    ).toMatchObject({ code: 'invalid_state' });
  });

  it('returns null for an undeclared constraint, other errors and non-errors', () => {
    expect(mapConstraintError(pgError('23505', 'sprints_one_active_idx'), {})).toBeNull();
    expect(mapConstraintError(pgError('23505'), {})).toBeNull();
    expect(mapConstraintError(pgError('40001', 'boards_key_unique'), {})).toBeNull();
    expect(mapConstraintError(pgError('23505', 'toString'), {})).toBeNull();
    expect(mapConstraintError('nope', {})).toBeNull();
    expect(mapConstraintError(null, {})).toBeNull();
  });
});

describe('scrubError', () => {
  it.each([
    'Missing api_key for the provider.',
    'The sort_key is not allowed.',
    'Use a public_key or a hash_check value',
  ])('leaves ordinary words that look like constraint names alone (%s)', (message) => {
    const error = commandError('validation_failed', message, {
      fields: [{ path: 'sort_key', message: 'api_key is required' }],
    });
    expect(scrubError(error)).toEqual(error);
  });

  it('drops the constraint field and the constraint name from what mapPgError builds', () => {
    for (const [code, name] of [
      ['23505', 'boards_key_unique'],
      ['23503', 'items_column_fkey'],
      ['23514', 'boards_stale_days_check'],
    ] as const) {
      const raw = mapPgError({ code, constraint: name });
      expect(JSON.stringify(raw)).toContain(name);
      const scrubbed = scrubError(raw);
      expect(JSON.stringify(scrubbed)).not.toContain(name);
      expect(scrubbed).not.toHaveProperty('constraint');
      expect(Object.keys(scrubbed).sort()).toEqual(['code', 'message']);
      expect(scrubbed.code).toBe(raw.code);
      expect(scrubbed.message.length).toBeGreaterThan(0);
    }
  });

  it('keeps code, fields, current and retryAfterMs and leaves ordinary messages alone', () => {
    const fields = [{ path: 'name', message: 'too long' }];
    const error = commandError('version_conflict', 'This was changed (by someone else).', {
      fields,
      current: { version: 3 },
      retryAfterMs: 5,
    });
    expect(scrubError(error)).toEqual(error);
  });

  it('replaces the message of a constraint error with the generic message of its code', () => {
    const raw = commandError('key_taken', 'boards_key_unique', { constraint: 'boards_key_unique' });
    expect(scrubError(raw)).toEqual({
      code: 'key_taken',
      message: 'That value is already in use.',
    });
    // A constraint name that does not look like our naming scheme is still removed.
    expect(
      scrubError(commandError('invalid_state', 'Bad: x_fkey was hit', { constraint: 'x_fkey' })),
    ).toEqual({ code: 'invalid_state', message: 'That is not allowed in the current state.' });
    expect(
      scrubError(commandError('internal', 'Database error', { constraint: 'odd-name' })).message,
    ).toBe('The request could not be applied.');
  });

  it.each([
    'Referenced record does not exist (items_column_fkey).',
    'Referenced record does not exist (items_column_fkey)!',
    'violates unique constraint "boards_key_unique"',
    'duplicate key value violates unique constraint boards_key_unique, retry',
    'check failed: constraint BOARDS_STALE_DAYS_CHECK.',
    'index sprints_one_active_idx;',
  ])('catches a constraint name in the message even with no constraint field (%s)', (message) => {
    const scrubbed = scrubError(commandError('invalid_parent', message));
    expect(scrubbed).toEqual({
      code: 'invalid_parent',
      message: 'A referenced record does not exist or belongs to another board.',
    });
  });

  it('drops fields that name a constraint, in the path or the message, and keeps clean ones', () => {
    const scrubbed = scrubError(
      commandError('validation_failed', 'A value is not allowed.', {
        fields: [
          { path: 'name', message: 'too long' },
          { path: '(boards_name_check)', message: 'bad' },
          { path: 'key', message: 'violates constraint boards_key_unique' },
        ],
      }),
    );
    expect(scrubbed).toEqual({
      code: 'validation_failed',
      message: 'A value is not allowed.',
      fields: [{ path: 'name', message: 'too long' }],
    });
    // A field naming a constraint also marks the message as constraint-derived.
    expect(
      scrubError(
        commandError('validation_failed', 'Something odd happened', {
          fields: [{ path: 'x', message: 'see constraint items_parent_fkey' }],
        }),
      ),
    ).toEqual({ code: 'validation_failed', message: 'A value is not allowed.' });
  });

  it('drops every field of an error that carries a constraint', () => {
    const scrubbed = scrubError(
      commandError('key_taken', 'taken', {
        constraint: 'odd-name',
        fields: [{ path: 'key', message: 'odd-name is taken' }],
      }),
    );
    expect(scrubbed).toEqual({ code: 'key_taken', message: 'That value is already in use.' });
  });
});
