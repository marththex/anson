// P3-25 unit tests: the schemas the sub-task tools ask a model for, and how the tools are wired. The
// calls themselves (the fake model server, retry, tier-up, wrapping, the facts-only request) are
// proved against a real PostgreSQL in test/integration/subtask-tools.int.test.ts.
import {
  ExtractedTasks,
  MAX_EXTRACTED_TASKS,
  StoryDraft,
  SummaryText,
} from '../../../shared/anson/schemas.js';
import { POINTS_SCALE } from '../../../shared/commands/common.js';
import { toStrictSchema } from '../../providers/schema.js';
import type { ToolContext } from '../run-types.js';
import { createAnsonToolRegistry, createSubtaskHandlers, STYLE_HANDLERS } from './index.js';

const draft = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  title: 'Export CSV',
  description: 'As a lead I want a CSV.',
  criteria: ['One', 'Two', 'Three'],
  points: 3,
  labels: ['export'],
  ...over,
});

describe('StoryDraft', () => {
  it('accepts a draft with 3 to 8 criteria', () => {
    for (const n of [3, 8]) {
      const criteria = Array.from({ length: n }, (_, i) => `Criterion ${i}`);
      expect(StoryDraft.safeParse(draft({ criteria })).success).toBe(true);
    }
  });

  it('rejects 2 and 9 criteria', () => {
    for (const n of [0, 2, 9]) {
      const criteria = Array.from({ length: n }, (_, i) => `Criterion ${i}`);
      expect(StoryDraft.safeParse(draft({ criteria })).success).toBe(false);
    }
  });

  it('bounds the title at 200 characters and refuses a blank one', () => {
    expect(StoryDraft.safeParse(draft({ title: 'x'.repeat(200) })).success).toBe(true);
    expect(StoryDraft.safeParse(draft({ title: 'x'.repeat(201) })).success).toBe(false);
    expect(StoryDraft.safeParse(draft({ title: '   ' })).success).toBe(false);
  });

  it('takes points only from the scale of the board', () => {
    for (const points of POINTS_SCALE) {
      expect(StoryDraft.safeParse(draft({ points })).success).toBe(true);
    }
    for (const points of [4, -1, '3', null]) {
      expect(StoryDraft.safeParse(draft({ points })).success).toBe(false);
    }
  });

  it('refuses a field the schema does not know and more than 10 labels', () => {
    expect(StoryDraft.safeParse(draft({ extra: 1 })).success).toBe(false);
    expect(StoryDraft.safeParse(draft({ labels: Array(11).fill('a') })).success).toBe(false);
  });
});

describe('ExtractedTasks and SummaryText', () => {
  it('takes tasks with a title and optional notes and hints', () => {
    const parsed = ExtractedTasks.parse({
      tasks: [
        { title: 'Fix login', dueHint: 'Friday' },
        { title: 'Docs', notes: 'n', assigneeHint: 'Ann' },
      ],
    });
    expect(parsed.tasks).toHaveLength(2);
    expect(ExtractedTasks.safeParse({ tasks: [] }).success).toBe(true);
  });

  it('refuses a task without a title, a stray field and more than the row cap', () => {
    expect(ExtractedTasks.safeParse({ tasks: [{ notes: 'x' }] }).success).toBe(false);
    expect(ExtractedTasks.safeParse({ tasks: [{ title: 'a', who: 'b' }] }).success).toBe(false);
    const many = Array.from({ length: MAX_EXTRACTED_TASKS + 1 }, () => ({ title: 'a' }));
    expect(ExtractedTasks.safeParse({ tasks: many }).success).toBe(false);
  });

  it('a summary is non-empty Markdown in one field', () => {
    expect(SummaryText.safeParse({ markdown: '- done: 5' }).success).toBe(true);
    expect(SummaryText.safeParse({ markdown: '  ' }).success).toBe(false);
    expect(SummaryText.safeParse({ text: 'x' }).success).toBe(false);
  });

  it('every schema can be written in strict mode for native structured output', () => {
    for (const schema of [StoryDraft, ExtractedTasks, SummaryText]) {
      expect(() => toStrictSchema(schema)).not.toThrow();
    }
  });
});

describe('wiring', () => {
  const ctx = { signal: new AbortController().signal } as unknown as ToolContext;

  it('check_story_style is built in; the model tools come from createSubtaskHandlers', () => {
    expect(Object.keys(STYLE_HANDLERS)).toEqual(['check_story_style']);
    const handlers = createSubtaskHandlers({
      client: { complete: jest.fn(), stream: jest.fn() },
      tiers: () => Promise.resolve(undefined),
    });
    expect(Object.keys(handlers).sort()).toEqual([
      'draft_story_text',
      'extract_tasks',
      'write_summary',
    ]);
  });

  it('without a model, the three model tools say not_available instead of failing', async () => {
    const registry = createAnsonToolRegistry();
    const outcome = await registry.get('write_summary')?.handler({ kind: 'risk', facts: {} }, ctx);
    expect(outcome).toMatchObject({ isError: true, summary: 'not_available' });
  });
});
