import { runFlags } from './activity.js';

describe('runFlags', () => {
  it.each([
    [3, 0, true, false],
    [3, 2, true, false],
    [3, 3, false, true],
    [0, 0, false, false],
    [1, 1, false, true],
  ])('%i undoable, %i undone: undoable %s, undone %s', (undoable, undone, canUndo, isUndone) => {
    expect(runFlags(undoable, undone)).toEqual({ undoable: canUndo, undone: isUndone });
  });
});
