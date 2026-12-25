import { threadMessageOf, toolLine } from './chat';

const row = (role: 'user' | 'assistant' | 'tool' | 'notice', content: unknown, seq = 0) => ({
  id: `m${seq}`,
  seq,
  role,
  source: 'text',
  content,
  run_id: null,
  created_at: new Date('2026-08-03T09:00:00Z'),
});

describe('toolLine', () => {
  it('says what a tool did in a few words and marks a failure', () => {
    expect(toolLine('get_burndown', 'done')).toBe('Checked burndown');
    expect(toolLine('search_items', 'done')).toBe('Searched items');
    expect(toolLine('archive_item', 'done')).toBe('Used archive item');
    expect(toolLine('get_item', 'error')).toBe('Checked item (failed)');
    expect(toolLine('get', 'done')).toBe('Used get');
    expect(toolLine('constructor', 'done')).toBe('Used constructor');
  });
});

describe('threadMessageOf', () => {
  it('shapes every kind of stored row and leaves reasoning items out', () => {
    expect(threadMessageOf(row('user', [{ type: 'text', text: 'Hi' }]))).toMatchObject({
      role: 'user',
      text: 'Hi',
      createdAt: '2026-08-03T09:00:00.000Z',
    });
    const assistant = threadMessageOf(
      row('assistant', [
        { type: 'text', text: 'Looking', partial: true },
        { type: 'tool_call', id: 'c1', name: 'get_item', arguments: { key: 'A-1' } },
        { type: 'reasoning', providerId: 'p', model: 'm', items: [{ encrypted: 'SECRET' }] },
      ]),
    );
    expect(assistant).toMatchObject({
      text: 'Looking',
      partial: true,
      toolCalls: [{ callId: 'c1', name: 'get_item', arguments: { key: 'A-1' } }],
    });
    expect(JSON.stringify(assistant)).not.toContain('SECRET');
    const tool = threadMessageOf(
      row('tool', [
        { type: 'tool_result', callId: 'c1', name: 'get_item', content: 'x'.repeat(9_000) },
      ]),
    );
    expect(tool.tool).toMatchObject({ callId: 'c1', status: 'done', line: 'Checked item' });
    expect(tool.tool?.detail.length).toBe(4_000);
    const notice = threadMessageOf(
      row('notice', [
        { type: 'text', text: 'Connect a model' },
        { type: 'link', href: '/settings/models', label: 'Settings' },
      ]),
    );
    expect(notice.link).toEqual({ href: '/settings/models', label: 'Settings' });
  });

  it('ignores content of an unknown shape', () => {
    const out = threadMessageOf(row('assistant', [null, 7, { type: 'chart' }, { type: 'text' }]));
    expect(out.text).toBeUndefined();
    expect(threadMessageOf(row('user', 'bare')).text).toBeUndefined();
  });
});
