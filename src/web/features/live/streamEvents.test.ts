import { QueryClient } from '@tanstack/react-query';
import { announcementFor } from './streamEvents.js';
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
