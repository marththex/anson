import {
  assistantParts,
  forTarget,
  messagesFromRow,
  repairToolPairs,
  storedParts,
  textOf,
  trimToFit,
} from './history.js';
import type { RunMessage } from './history.js';

const A = { providerId: 'p-a', model: 'm-a' };
const B = { providerId: 'p-b', model: 'm-b' };

const user = (content: string): RunMessage => ({ role: 'user', content });
const tool = (callId: string, content = '{}'): RunMessage => ({ role: 'tool', callId, content });
const assistant = (text: string, ids: string[] = []): RunMessage => ({
  role: 'assistant',
  text,
  ...(ids.length > 0
    ? { toolCalls: ids.map((id) => ({ id, name: 'read_note', arguments: {} })) }
    : {}),
});

/** No tool message without its call right before it, and no call without its result. */
function paired(messages: readonly RunMessage[]): boolean {
  const open = new Set<string>();
  let last: RunMessage | undefined;
  for (const m of messages) {
    if (m.role === 'assistant') for (const c of m.toolCalls ?? []) open.add(c.id);
    if (m.role === 'tool') {
      if (!open.delete(m.callId)) return false;
      if (last?.role !== 'assistant' && last?.role !== 'tool') return false;
    }
    last = m;
  }
  return open.size === 0;
}

describe('stored parts', () => {
  it('reads the parts it knows and ignores the rest', () => {
    expect(
      storedParts([
        { type: 'text', text: 'hi' },
        { type: 'card', id: 1 },
        { type: 'tool_call', id: 'c1', name: 'n', arguments: { a: 1 } },
        { type: 'tool_result', callId: 'c1', content: '{}' },
        { type: 'reasoning', providerId: 'p', model: 'm', items: [1] },
        { type: 'text', text: 5 },
        'junk',
        null,
      ]).map((p) => p.type),
    ).toEqual(['text', 'tool_call', 'tool_result', 'reasoning']);
    expect(storedParts({ type: 'text', text: 'one' })).toEqual([{ type: 'text', text: 'one' }]);
    expect(storedParts('text')).toEqual([]);
  });

  it('joins the text parts of a stored message', () => {
    expect(
      textOf([
        { type: 'text', text: 'a' },
        { type: 'tool_call', id: 'c', name: 'n', arguments: {} },
        { type: 'text', text: 'b' },
      ]),
    ).toBe('a\nb');
  });
});

describe('assistant turns and their stored form', () => {
  it('stores text, calls and reasoning with where the reasoning came from, and reads them back', () => {
    const parts = assistantParts(
      {
        text: 'looking',
        toolCalls: [{ id: 'c1', name: 'read_note', arguments: { topic: 'x' } }],
        reasoning: [{ type: 'reasoning', encrypted_content: 'e' }],
      },
      A,
    );
    expect(parts.map((p) => p.type)).toEqual(['text', 'tool_call', 'reasoning']);
    const [message] = messagesFromRow({ role: 'assistant', content: parts });
    expect(message).toMatchObject({
      role: 'assistant',
      text: 'looking',
      toolCalls: [{ id: 'c1', name: 'read_note' }],
      reasoning: [{ encrypted_content: 'e' }],
      origin: A,
    });
  });

  it('stores nothing for a turn with nothing in it, and keeps no reasoning when there is none', () => {
    expect(assistantParts({ text: '' }, A)).toEqual([]);
    expect(assistantParts({ text: 'x', reasoning: [] }, A).map((p) => p.type)).toEqual(['text']);
  });

  it('turns rows of each role into turns, and leaves notices to the person', () => {
    expect(messagesFromRow({ role: 'user', content: [{ type: 'text', text: 'q' }] })).toEqual([
      { role: 'user', content: 'q' },
    ]);
    expect(
      messagesFromRow({
        role: 'tool',
        content: [
          { type: 'tool_result', callId: 'c1', content: 'r1' },
          { type: 'tool_result', callId: 'c2', content: 'r2' },
        ],
      }),
    ).toEqual([tool('c1', 'r1'), tool('c2', 'r2')]);
    expect(messagesFromRow({ role: 'notice', content: [{ type: 'text', text: 'n' }] })).toEqual([]);
  });
});

describe('forTarget: reasoning items follow their provider and model', () => {
  const turn: RunMessage = {
    role: 'assistant',
    text: 't',
    reasoning: [{ id: 'rs1' }],
    origin: A,
  };

  it('keeps them for the provider and model that wrote them', () => {
    expect(forTarget([turn], A)[0]).toMatchObject({ reasoning: [{ id: 'rs1' }] });
  });

  it('drops them for another provider, another model, or a turn with no recorded origin', () => {
    expect(forTarget([turn], B)[0]).not.toHaveProperty('reasoning');
    expect(forTarget([turn], { providerId: 'p-a', model: 'm-other' })[0]).not.toHaveProperty(
      'reasoning',
    );
    expect(forTarget([{ ...turn, origin: undefined }], A)[0]).not.toHaveProperty('reasoning');
  });

  it('never sends the origin to the provider and leaves other roles alone', () => {
    const [a, u] = forTarget([turn, user('hi')], A);
    expect(a).not.toHaveProperty('origin');
    expect(u).toEqual(user('hi'));
  });
});

describe('repairToolPairs', () => {
  it('keeps a complete pair as it is', () => {
    const list = [user('q'), assistant('', ['c1']), tool('c1'), assistant('a')];
    expect(repairToolPairs(list)).toEqual(list);
  });

  it('drops a result whose call is gone', () => {
    expect(repairToolPairs([tool('c0'), user('q')])).toEqual([user('q')]);
    expect(repairToolPairs([user('q'), assistant('a'), tool('c9')])).toEqual([
      user('q'),
      assistant('a'),
    ]);
  });

  it('drops a call that has no result, and the turn itself when nothing else is in it', () => {
    expect(repairToolPairs([user('q'), assistant('', ['c1'])])).toEqual([user('q')]);
    const kept = repairToolPairs([user('q'), assistant('thinking', ['c1'])]);
    expect(kept).toEqual([user('q'), assistant('thinking')]);
  });

  it('keeps only the calls that were answered, once each', () => {
    const out = repairToolPairs([
      user('q'),
      assistant('', ['c1', 'c2']),
      tool('c1'),
      tool('c1', 'again'),
      tool('zz'),
    ]);
    expect(out).toEqual([user('q'), assistant('', ['c1']), tool('c1')]);
  });
});

describe('trimToFit never orphans a tool result', () => {
  const history: RunMessage[] = [];
  for (let i = 0; i < 5; i++) {
    history.push(user(`question ${i}`.padEnd(40, '.')));
    history.push(assistant('', [`c${i}`]));
    history.push(tool(`c${i}`, 'r'.repeat(60)));
    history.push(assistant(`answer ${i}`.padEnd(40, '.')));
  }
  history.push(user('the latest question'));
  const size = (m: readonly RunMessage[]): number =>
    m.reduce((n, x) => n + (x.role === 'assistant' ? x.text.length : x.content.length), 0);

  it('keeps everything when it fits', () => {
    expect(trimToFit(history, () => true)).toEqual(history);
  });

  it('is valid at every size: starts at a user turn, pairs intact, newest user turn kept', () => {
    for (let limit = 0; limit <= size(history); limit += 7) {
      const out = trimToFit(history, (c) => size(c) <= limit);
      expect(paired(out)).toBe(true);
      expect(out[0]?.role).toBe('user');
      expect(out[out.length - 1]).toEqual(user('the latest question'));
    }
  });

  it('returns the smallest valid list when nothing fits, and does not change its input', () => {
    const copy = structuredClone(history);
    expect(trimToFit(history, () => false)).toEqual([user('the latest question')]);
    expect(history).toEqual(copy);
  });

  it('copes with a list that has no user turn', () => {
    expect(paired(trimToFit([assistant('a'), assistant('b')], () => true))).toBe(true);
    expect(trimToFit([], () => true)).toEqual([]);
  });
});
