import { z } from 'zod';
import { decodeCursor, encodeCursor, filterHash } from './cursor';

const BOARD = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const shape = z.strictObject({ id: z.number().int() });
const scope = { kind: 'events', boardId: BOARD } as const;

describe('cursors', () => {
  it('round-trips a position', () => {
    const raw = encodeCursor(scope, { id: 42 });
    expect(raw).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(raw, scope, shape)).toEqual({ ok: true, value: { id: 42 } });
  });

  it('refuses another board, another list, another entity and a wrong position', () => {
    const raw = encodeCursor(scope, { id: 42 });
    expect(decodeCursor(raw, { ...scope, boardId: OTHER }, shape).ok).toBe(false);
    expect(decodeCursor(raw, { ...scope, kind: 'items' }, shape).ok).toBe(false);
    expect(decodeCursor(raw, { ...scope, entityId: OTHER }, shape).ok).toBe(false);
    expect(decodeCursor(encodeCursor(scope, { id: 'x' }), scope, shape).ok).toBe(false);
    expect(decodeCursor(encodeCursor(scope, { id: 1, extra: 2 }), scope, shape).ok).toBe(false);
  });

  it('ties a cursor to its filter set, whatever the key order of the filters', () => {
    const a = filterHash({ q: 'x', type: ['bug'], sprint: undefined });
    expect(a).toBe(filterHash({ type: ['bug'], q: 'x' }));
    expect(a).not.toBe(filterHash({ q: 'y', type: ['bug'] }));
    const raw = encodeCursor({ ...scope, filter: a }, { id: 1 });
    expect(decodeCursor(raw, { ...scope, filter: a }, shape).ok).toBe(true);
    expect(decodeCursor(raw, { ...scope, filter: filterHash({ q: 'y' }) }, shape).ok).toBe(false);
    expect(decodeCursor(raw, scope, shape).ok).toBe(false);
    expect(decodeCursor(encodeCursor(scope, { id: 1 }), { ...scope, filter: a }, shape).ok).toBe(
      false,
    );
  });

  it('ignores the order, repeats and case of list values and q', () => {
    const a = filterHash({ type: ['bug', 'story'], label: ['b', 'a'], q: 'Pass ' });
    expect(a).toBe(filterHash({ type: ['story', 'bug', 'bug'], label: ['a', 'b'], q: 'pass' }));
    expect(filterHash({ type: 'story,bug' })).toBe(filterHash({ type: ['bug', 'story'] }));
    expect(filterHash({ type: ['bug'] })).not.toBe(filterHash({ type: ['bug', 'story'] }));
    expect(filterHash({ label: ['A'] })).not.toBe(filterHash({ label: ['a'] }));
  });

  it.each([
    '',
    'not a cursor!',
    '%%%',
    Buffer.from('not json').toString('base64url'),
    Buffer.from('[]').toString('base64url'),
    Buffer.from('{"v":2}').toString('base64url'),
    Buffer.from('null').toString('base64url'),
    'A'.repeat(500),
  ])('answers validation_failed on cursor for %j, never throws', (raw) => {
    const result = decodeCursor(raw, scope, shape);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
      expect(result.error.fields?.[0]?.path).toBe('cursor');
    }
  });
});
