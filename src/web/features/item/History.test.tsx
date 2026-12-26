import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { fakeResponse } from '../../api/fakeResponse.js';
import { createQueryClient } from '../../api/query.js';
import { stubFetch } from '../wizard/wizardTestKit.js';
import { canUndo, describeEvent, eventText, History, showValue } from './History.js';
import type { HistoryEvent } from './itemApi.js';

let nextId = 1;
function event(over: Partial<HistoryEvent> = {}): HistoryEvent {
  nextId += 1;
  return {
    id: nextId,
    type: 'item.updated',
    occurredAt: '2027-01-02T09:00:00.000Z',
    actor: { type: 'user', id: 'u1', displayName: 'Sam' },
    trigger: null,
    reason: null,
    commandId: `cmd-${nextId}`,
    undoOf: null,
    undoable: true,
    undone: false,
    ...over,
  };
}

describe('canUndo: the item History (REQ-CMD-07, P3-34)', () => {
  it('offers Undo for every live undo event of one undo.run, not only the lowest id of its command', () => {
    const originals = [event({ id: 10 }), event({ id: 11 }), event({ id: 12 })];
    const undos = originals.map((o, i) =>
      event({
        id: 20 + i,
        commandId: 'run-undo',
        undoOf: o.id,
        actor: { type: 'user', id: 'u', displayName: 'Sam' },
      }),
    );
    const all = [...undos].reverse().concat(originals);
    expect(undos.map((u) => canUndo(u, all))).toEqual([true, true, true]);
  });

  it('stops offering Undo for an undo event that was undone itself', () => {
    const original = event({ id: 10, undone: true });
    const first = event({ id: 20, commandId: 'run-undo', undoOf: 10 });
    const second = event({ id: 21, commandId: 'run-undo', undoOf: 11 });
    const redo = event({ id: 30, commandId: 'redo', undoOf: 21 });
    const all = [redo, second, first, original];
    expect(canUndo(first, all)).toBe(true);
    expect(canUndo(second, all)).toBe(false);
  });

  it('still offers an ordinary event only through the first event of its command', () => {
    const first = event({ id: 40, commandId: 'same' });
    const second = event({ id: 41, commandId: 'same' });
    expect(canUndo(first, [second, first])).toBe(true);
    expect(canUndo(second, [second, first])).toBe(false);
  });

  it('never offers an event written for a parent, a revert of a sprint, or one the server does not allow', () => {
    expect(canUndo(event({ undoOf: 5, extra: { viaParentId: 'p' } }), [])).toBe(false);
    expect(canUndo(event({ type: 'sprint.startReverted', undoOf: 5 }), [])).toBe(false);
    expect(canUndo(event({ undoable: false, undoOf: 5 }), [])).toBe(false);
  });
});

describe('event words', () => {
  it('names the changed fields of an update and falls back to plain text', () => {
    expect(describeEvent('item.updated', ['title', 'blockedReason'])).toBe(
      'Updated title, blocked reason',
    );
    expect(describeEvent('item.updated', [])).toBe('Updated the item');
    expect(describeEvent('item.moved', [])).toBe('Moved the item');
    expect(describeEvent('proposal.accepted', [])).toBe('Event: proposal accepted');
    expect(eventText(event({ changes: [{ field: 'points', before: 1, after: 2 }] }))).toBe(
      'Updated story points',
    );
  });

  it('shows values as words', () => {
    expect(showValue(null)).toBe('empty');
    expect(showValue([])).toBe('empty');
    expect(showValue([{ text: 'A', done: true }])).toBe('[x] A');
    expect(showValue(3)).toBe('3');
  });
});

describe('History: Undo buttons (P3-34)', () => {
  it('renders an Undo button for every live undo event of one undo.run and sends undo.event for the one clicked', async () => {
    const undos = [30, 31, 32].map((id, i) =>
      event({
        id,
        type: 'item.updated',
        commandId: 'one-undo-run',
        undoOf: 10 + i,
        changes: [{ field: 'title', before: 'a', after: 'b' }],
      }),
    );
    stubFetch({
      'GET /api/boards/OPS/items/OPS-1/history?limit=50': () =>
        fakeResponse({ items: [...undos].reverse(), nextCursor: null }),
    });
    const run = jest.fn(() => Promise.resolve({ ok: true as const, value: undefined }));
    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <History
          boardKey="OPS"
          itemKey="OPS-1"
          readOnly={false}
          commands={{
            run,
            busy: false,
            track: () => undefined,
            setUnsaved: () => undefined,
            drain: () => Promise.resolve(true),
          }}
        />
      </QueryClientProvider>,
    );
    const buttons = await screen.findAllByRole('button', { name: /^Undo:/ });
    expect(buttons).toHaveLength(3);
    await userEvent.click(buttons[0] as HTMLElement);
    expect(run).toHaveBeenCalledTimes(1);
    const [name, build] = run.mock.calls[0] as unknown as [string, () => unknown];
    expect([name, build()]).toEqual(['undo.event', { eventId: 32 }]);
  });
});
