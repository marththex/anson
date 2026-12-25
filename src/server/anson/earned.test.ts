import { EARNED_MIN_PERCENT, EARNED_WINDOW, approvalStats, earnsSuggestion } from './earned.js';
import type { ProposalStatus } from '../commands/proposal-store.js';

/** A history of `n` statuses, newest first: the first `approved` are accepted, the rest rejected. */
const history = (approved: number, total: number): ProposalStatus[] =>
  Array.from({ length: total }, (_, i) => (i < approved ? 'accepted' : 'rejected'));

describe('approvalStats', () => {
  it('needs 50 decided proposals: 49 gives nothing, 50 gives a record', () => {
    expect(approvalStats(history(49, 49))).toBeNull();
    expect(approvalStats(history(50, 49))).toBeNull();
    expect(approvalStats(history(50, 50))).toEqual({ window: 50, approved: 50, rate: 1 });
    expect(EARNED_WINDOW).toBe(50);
  });

  it('counts accepted as approved and rejected as not', () => {
    expect(approvalStats(history(47, 50))).toEqual({ window: 50, approved: 47, rate: 0.94 });
    expect(approvalStats(history(48, 50))).toEqual({ window: 50, approved: 48, rate: 0.96 });
    expect(approvalStats(history(0, 50))).toEqual({ window: 50, approved: 0, rate: 0 });
  });

  it('takes only the latest 50: older decisions fall out of the window', () => {
    // Newest first: 50 accepted, then 20 rejected that are older than the window.
    const longer: ProposalStatus[] = [...history(50, 50), ...history(0, 20)];
    expect(approvalStats(longer)).toEqual({ window: 50, approved: 50, rate: 1 });
    // The newest 3 are rejected: they count, the 3 oldest accepted fall out.
    const recentRejects: ProposalStatus[] = [
      ...history(0, 3),
      ...history(47, 47),
      ...history(3, 3),
    ];
    expect(approvalStats(recentRejects)?.approved).toBe(47);
  });

  it('ignores superseded, expired and pending proposals: they neither count nor take a place', () => {
    const noisy: ProposalStatus[] = [];
    for (const s of history(50, 50)) noisy.push('superseded', 'expired', 'pending', s);
    expect(approvalStats(noisy)).toEqual({ window: 50, approved: 50, rate: 1 });
    // 49 decided between lots of superseded and expired ones is still only 49.
    const short: ProposalStatus[] = [];
    for (const s of history(49, 49)) short.push('expired', 'superseded', s);
    expect(approvalStats(short)).toBeNull();
  });

  it('takes a window size, for the boundary of a rate at 94.9 and 95 percent', () => {
    expect(approvalStats(history(949, 1000), 1000)).toEqual({
      window: 1000,
      approved: 949,
      rate: 0.949,
    });
  });
});

describe('earnsSuggestion', () => {
  it('is 95 percent or more, compared in whole numbers', () => {
    expect(EARNED_MIN_PERCENT).toBe(95);
    // 94.9 percent: not enough. 95.0 percent: enough. (Window 1000 to get that precision.)
    expect(earnsSuggestion(approvalStats(history(949, 1000), 1000))).toBe(false);
    expect(earnsSuggestion(approvalStats(history(950, 1000), 1000))).toBe(true);
    expect(earnsSuggestion(approvalStats(history(951, 1000), 1000))).toBe(true);
    // At the real window of 50 the rates are steps of 2 percent: 47 is 94 %, 48 is 96 %.
    expect(earnsSuggestion(approvalStats(history(47, 50)))).toBe(false);
    expect(earnsSuggestion(approvalStats(history(48, 50)))).toBe(true);
    expect(earnsSuggestion(approvalStats(history(50, 50)))).toBe(true);
  });

  it('is false without a record (fewer than 50 decisions)', () => {
    expect(earnsSuggestion(null)).toBe(false);
    expect(earnsSuggestion(approvalStats(history(49, 49)))).toBe(false);
  });

  it('does not let float rounding decide a 95 percent record', () => {
    // 0.95 * 20 is 19 exactly in integers; 19 / 20 would also do, but 57/60 is 0.95 in floats only
    // approximately.
    expect(earnsSuggestion({ window: 60, approved: 57, rate: 57 / 60 })).toBe(true);
    expect(earnsSuggestion({ window: 60, approved: 56, rate: 56 / 60 })).toBe(false);
  });
});
