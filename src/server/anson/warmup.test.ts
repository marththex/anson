import { editFraction } from '../../shared/editRatio.js';
import type { EditFraction } from '../../shared/editRatio.js';
import {
  WARMUP_MIN_ACCEPTED,
  draftEditFraction,
  draftFieldsOf,
  isStoryDraft,
  medianWithinLimit,
  warmupClears,
} from './warmup.js';

/** `n` ratios of distance/length each. */
const same = (n: number, distance: number, length: number): EditFraction[] =>
  Array.from({ length: n }, () => ({ distance, length }));

describe('warmupClears', () => {
  it('needs 20 accepted story drafts: 19 clean ones are not enough, 20 are', () => {
    expect(warmupClears(same(19, 0, 100))).toBe(false);
    expect(warmupClears(same(20, 0, 100))).toBe(true);
    expect(warmupClears([])).toBe(false);
    expect(WARMUP_MIN_ACCEPTED).toBe(20);
  });

  it('clears at a median of exactly 0.15 and not just above it', () => {
    expect(warmupClears(same(20, 3, 20))).toBe(true); // 0.15
    expect(warmupClears(same(20, 15, 100))).toBe(true); // 0.15
    expect(warmupClears(same(20, 4, 26))).toBe(false); // 0.1538...
    expect(warmupClears(same(20, 1501, 10_000))).toBe(false); // 0.1501
    expect(warmupClears(same(20, 1500, 10_000))).toBe(true);
  });

  it('takes the mean of the two middle values for an even count, exactly', () => {
    // Ten at 0.1 and ten at 0.2: the median is (0.1 + 0.2) / 2 = 0.15, which is allowed (in floats
    // that sum is 0.15000000000000002).
    const mixed = [...same(10, 1, 10), ...same(10, 2, 10)];
    expect(warmupClears(mixed)).toBe(true);
    // Ten at 0.1 and ten at 0.2001: the median is just above 0.15.
    expect(warmupClears([...same(10, 1, 10), ...same(10, 2001, 10_000)])).toBe(false);
  });

  it('is not moved by a few big edits: the median ignores outliers', () => {
    const outliers = [...same(9, 1, 1), ...same(11, 0, 100)]; // nine rewrites, eleven untouched
    expect(warmupClears(outliers)).toBe(true);
    const many = [...same(10, 1, 1), ...same(10, 0, 100)]; // ten rewrites: median 0.5
    expect(warmupClears(many)).toBe(false);
  });

  it('looks only at the latest 20 of the list (newest first)', () => {
    // The 20 newest are clean; older heavy edits do not count.
    expect(warmupClears([...same(20, 0, 50), ...same(30, 50, 50)])).toBe(true);
    // The newest 20 are heavy edits; older clean ones do not help.
    expect(warmupClears([...same(20, 50, 50), ...same(30, 0, 50)])).toBe(false);
  });

  it('reads two empty texts as ratio 0', () => {
    expect(warmupClears(same(20, 0, 0))).toBe(true);
  });
});

describe('medianWithinLimit', () => {
  it('uses the middle value for an odd count and false for none', () => {
    expect(medianWithinLimit([])).toBe(false);
    expect(medianWithinLimit([{ distance: 3, length: 20 }])).toBe(true);
    expect(medianWithinLimit([{ distance: 4, length: 20 }])).toBe(false);
    expect(
      medianWithinLimit([
        { distance: 0, length: 10 },
        { distance: 9, length: 10 },
        { distance: 1, length: 10 },
      ]),
    ).toBe(true);
  });
});

describe('draft text of a stored create', () => {
  it('reads title, description and the text of each criterion, leniently', () => {
    expect(
      draftFieldsOf({
        type: 'story',
        title: 'T',
        description: 'D',
        criteria: [{ text: 'a', done: false }, { text: 'b' }, 'c', 42, null],
      }),
    ).toEqual({ title: 'T', description: 'D', criteria: ['a', 'b', 'c', '', ''] });
    expect(draftFieldsOf(null)).toEqual({ title: '' });
    expect(draftFieldsOf({ title: 5, criteria: 'x' })).toEqual({
      title: '',
      description: '',
      criteria: [],
    });
  });

  it('computes the ratio of what was proposed against what ran', () => {
    const proposed = { type: 'story', title: 'abcdefghijklmnopqr' }; // 18 + 2 separators = 20
    expect(draftEditFraction(proposed, proposed)).toEqual({ distance: 0, length: 20 });
    expect(draftEditFraction(proposed, { ...proposed, title: 'XYZdefghijklmnopqr' })).toEqual({
      distance: 3,
      length: 20,
    });
    // An added description and a criterion are edits too.
    expect(
      draftEditFraction(
        { title: 'T' },
        { title: 'T', description: 'dd', criteria: [{ text: 'c', done: false }] },
      ),
    ).toEqual(editFraction('T\n\n', 'T\ndd\nc'));
  });

  it('counts a draft of an epic, story, bug or spike, not a task or another command', () => {
    expect(isStoryDraft({ commandName: 'item.create', actionTypes: ['draft_story'] })).toBe(true);
    expect(
      isStoryDraft({
        commandName: 'item.create',
        actionTypes: ['draft_story', 'change_scope_active'],
      }),
    ).toBe(true);
    expect(isStoryDraft({ commandName: 'item.create', actionTypes: ['create_task'] })).toBe(false);
    expect(isStoryDraft({ commandName: 'item.update', actionTypes: ['draft_story'] })).toBe(false);
  });
});
