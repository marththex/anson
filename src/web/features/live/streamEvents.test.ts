import { QueryClient } from '@tanstack/react-query';
import { announcementFor, invalidationsFor } from './streamEvents.js';
import { queryKeys } from './queryKeys.js';

describe('announcementFor', () => {
  it('reads item keys from an infinite list such as the Backlog cache', () => {
    const client = new QueryClient();
    client.setQueryData([...queryKeys.items('ANS'), 'backlog', 'none', ''], {
      pageParams: [null],
      pages: [{ items: [{ id: 'i5', key: 'ANS-5', columnName: 'Review' }], nextCursor: null }],
    });
    const frame = {
      kind: 'board' as const,
      data: { id: 1, type: 'item.moved', itemId: 'i5', actorType: 'user', actorId: 'other' },
    };
    expect(announcementFor(client, 'ANS', frame as never, 'me')).toBe('ANS-5 moved to Review');
    expect(
      announcementFor(
        client,
        'ANS',
        { ...frame, data: { ...frame.data, type: 'item.archived' } } as never,
        'me',
      ),
    ).toBe('ANS-5 was archived');
  });
});

describe('invalidationsFor sprint reads', () => {
  const sprints = queryKeys.sprints('ANS');
  it.each([
    'item.sprintSet',
    'item.created',
    'item.archived',
    'item.unarchived',
    'item.moved',
    'item.updated',
  ])('%s refreshes the sprint reads', (type) => {
    expect(invalidationsFor('ANS', type)).toContainEqual(sprints);
  });
  it.each(['item.ranked', 'item.assigned', 'item.linked', 'item.criterionToggled'])(
    '%s leaves the sprint reads alone',
    (type) => {
      expect(invalidationsFor('ANS', type)).not.toContainEqual(sprints);
    },
  );
  it('refreshes them for every sprint event', () => {
    expect(invalidationsFor('ANS', 'sprint.capacitySet')).toContainEqual(sprints);
  });
});

describe('invalidationsFor Anson status', () => {
  it.each(['board.ansonPaused', 'board.ansonResumed', 'board.autonomyModeSet', 'board.budgetSet'])(
    '%s refreshes the Anson reads (status, prompts)',
    (type) => {
      expect(invalidationsFor('ANS', type)).toContainEqual(['board', 'ANS', 'anson']);
    },
  );

  it('leaves them alone for other board events', () => {
    expect(invalidationsFor('ANS', 'board.columnCreated')).not.toContainEqual([
      'board',
      'ANS',
      'anson',
    ]);
  });
});
