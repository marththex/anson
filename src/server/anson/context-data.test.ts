import { roundPoints } from './context-data.js';

// The point scale the database allows is multiples of 0.5, so a real sum is exact today; the
// rounding keeps a float artefact out of the prompt if that scale ever gains tenths.
describe('roundPoints', () => {
  it('rounds the float sum of tenths back to one decimal', () => {
    // Guard: the plain float sums really carry an artefact.
    expect(0.1 + 0.2).not.toBe(0.3);
    expect(0.1 + 0.7).not.toBe(0.8);
    expect(roundPoints(0.1 + 0.2)).toBe(0.3);
    expect(roundPoints(0.1 + 0.7)).toBe(0.8);
    expect(roundPoints(0.1 + 0.2 + 0.4)).toBe(0.7);
    expect(String(roundPoints(1.1 + 2.2))).toBe('3.3');
  });

  it('leaves whole and half points alone', () => {
    for (const points of [0, 0.5, 1, 2.5, 13, 40, 61.5]) expect(roundPoints(points)).toBe(points);
  });
});
