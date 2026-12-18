import { DEFAULT_CONSTRAINT_ERRORS, mapConstraintError } from './constraints.js';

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
