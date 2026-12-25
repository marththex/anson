import type { Result } from '../../shared/result.js';
import { DEFAULT_SYSTEM_PROMPT, defaultContextBuilder } from './context-default.js';
import type { RunMessage } from './history.js';
import type { BuiltContext, ContextFailure, ContextRequest } from './run-types.js';
import type { TierSetup } from './tiers.js';

const setup: TierSetup = {
  tier: 'planner',
  providerId: 'p-1',
  model: 'm-1',
  config: {} as TierSetup['config'],
  reasoningEffort: 'low',
  maxOutputTokens: 256,
  contextWindow: 1024,
  detectedContext: null,
};

function build(over: Partial<ContextRequest>): Result<BuiltContext, ContextFailure> {
  const out = defaultContextBuilder({
    task: { name: 'chat', boardKey: 'B', tier: 'planner', trigger: { type: 'request', ref: 'r' } },
    runId: 'run-1',
    boardId: 'board-1',
    tier: 'planner',
    setup,
    history: [],
    transcript: [],
    tools: [],
    ...over,
  });
  if (out instanceof Promise) throw new Error('the default builder is synchronous');
  return out;
}

describe('defaultContextBuilder', () => {
  it('uses the thread, then the run so far, with the fixed system line and a cache key', () => {
    const history: RunMessage[] = [{ role: 'user', content: 'hello' }];
    const transcript: RunMessage[] = [{ role: 'assistant', text: 'hi' }];
    const out = build({ history, transcript });
    expect(out).toEqual({
      ok: true,
      value: {
        system: DEFAULT_SYSTEM_PROMPT,
        messages: [...history, ...transcript],
        cacheKey: 'anson:board-1:planner',
      },
    });
  });

  it("starts a run with no thread from the task's own input", () => {
    const out = build({
      task: {
        name: 'standup',
        boardKey: 'B',
        tier: 'planner',
        trigger: { type: 'schedule', ref: 'j' },
        input: 'Write it.',
      },
    });
    expect(out).toMatchObject({
      ok: true,
      value: { messages: [{ role: 'user', content: 'Write it.' }] },
    });
  });

  it('fails when there is nothing to answer', () => {
    expect(build({})).toMatchObject({ ok: false, error: { code: 'no_input' } });
  });

  it('trims the oldest turns to fit the window and keeps the newest user turn', () => {
    const history: RunMessage[] = [];
    for (let i = 0; i < 20; i++) {
      history.push({ role: 'user', content: `old question ${i} ${'x'.repeat(200)}` });
      history.push({ role: 'assistant', text: `old answer ${i} ${'y'.repeat(200)}` });
    }
    history.push({ role: 'user', content: 'the newest question' });
    const out = build({ history });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.value.messages.length).toBeLessThan(history.length);
    expect(out.value.messages[out.value.messages.length - 1]).toEqual({
      role: 'user',
      content: 'the newest question',
    });
  });

  it('counts the tools and the response schema in what has to fit', () => {
    const history: RunMessage[] = [
      { role: 'user', content: 'older '.repeat(100) },
      { role: 'assistant', text: 'answer '.repeat(100) },
      { role: 'user', content: 'now' },
    ];
    const bare = build({ history });
    const heavy = build({
      history,
      tools: [{ name: 't', description: 'd'.repeat(1500), parameters: { type: 'object' } }],
    });
    if (!bare.ok || !heavy.ok) throw new Error('should build');
    expect(heavy.value.messages.length).toBeLessThan(bare.value.messages.length);
  });
});

describe('defaultContextBuilder and the task input (review B L2)', () => {
  const scheduled = {
    name: 'standup',
    boardKey: 'B',
    tier: 'planner' as const,
    trigger: { type: 'schedule' as const, ref: 'j' },
    input: 'Write today.',
  };

  it('appends the input after a thread that already has posts, for a run that is not a request', () => {
    const history: RunMessage[] = [
      { role: 'user', content: 'Write yesterday.' },
      { role: 'assistant', text: 'Yesterday' },
    ];
    const out = build({ task: scheduled, history });
    expect(out).toMatchObject({
      ok: true,
      value: {
        messages: [
          { role: 'user', content: 'Write yesterday.' },
          { role: 'assistant', text: 'Yesterday' },
          { role: 'user', content: 'Write today.' },
        ],
      },
    });
  });

  it('does not add the input to a request, whose last message is the stored user message', () => {
    const history: RunMessage[] = [{ role: 'user', content: 'hello' }];
    const out = build({
      task: { ...scheduled, trigger: { type: 'request', ref: 'r' } },
      history,
    });
    expect(out).toMatchObject({
      ok: true,
      value: { messages: [{ role: 'user', content: 'hello' }] },
    });
  });
});
