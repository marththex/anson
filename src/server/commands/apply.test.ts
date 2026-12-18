import { versionConflict } from './apply.js';

describe('versionConflict', () => {
  it('passes when there is nothing to check or every version matches', () => {
    expect(versionConflict(null).ok).toBe(true);
    expect(versionConflict({ expected: 2, actual: 2, current: {} }).ok).toBe(true);
    expect(
      versionConflict([
        { expected: 1, actual: 1, current: 'a' },
        { expected: 4, actual: 4, current: 'b' },
      ]).ok,
    ).toBe(true);
  });

  it('reports the current values of the first stale check among several', () => {
    const res = versionConflict([
      { expected: 1, actual: 1, current: 'fresh' },
      { expected: 3, actual: 5, current: { version: 5 } },
      { expected: 1, actual: 9, current: 'later' },
    ]);
    expect(res).toMatchObject({
      ok: false,
      error: { code: 'version_conflict', current: { version: 5 } },
    });
  });

  it('reports a single stale check', () => {
    expect(versionConflict({ expected: 1, actual: 2, current: 'x' })).toMatchObject({
      ok: false,
      error: { code: 'version_conflict', current: 'x' },
    });
  });
});
