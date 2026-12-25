import { TASK_TOOLS } from '../tools/groups.js';
import {
  countQuestions,
  cutQuestions,
  INTERVIEW_TASK_NAME,
  interviewTask,
  MAX_INTERVIEW_QUESTIONS,
  overCapInstruction,
  questionNote,
} from './interview.js';

describe('countQuestions', () => {
  it.each([
    ['', 0],
    ['No question here.', 0],
    ['Who uses it?', 1],
    ['Who uses it? What for? And when?', 3],
    ['Who uses it?\nWhat for?', 2],
    ['Really?? Yes?!', 2],
    ['Users?, goals?: and so?— done?.', 4],
    ['Visit http://x.com/a?b=1 and https://y.org/?q', 0],
    ['a.com/x?y=1 is not one', 0],
    ['a.com/x?&b and a.com/x?=1', 0],
    ['See https://x.com/page? now', 0],
    ['你们的用户是谁？目标是什么？预算呢？', 3],
    ['誰が使いますか？目標は何ですか？', 2],
    ['Who uses it?Why? And when?Tell me', 3],
    ['Is it ready?Yes', 1],
    ['Fullwidth？ Next？', 2],
    ['"Who is it?" she asked.', 1],
    ['See https://example.com/page?id=1 for details.', 0],
    ['Is it (a) board?', 1],
  ])('counts %j as %i', (text, n) => {
    expect(countQuestions(text)).toBe(n);
  });
});

describe('cutQuestions', () => {
  it('leaves a text that fits alone', () => {
    expect(cutQuestions('One? Two?', 2)).toBe('One? Two?');
  });

  it('keeps the questions that fit and the text before them, and drops the rest', () => {
    expect(cutQuestions('Intro. Who uses it? What for? And when? Thanks.', 2)).toBe(
      'Intro. Who uses it? What for?',
    );
  });

  it('cuts before the sentence of the first question when none may be asked', () => {
    expect(cutQuestions('We build boards. Who uses them? Tell me.', 0)).toBe('We build boards.');
    expect(cutQuestions('Who uses them?', 0)).toBe('');
  });

  it('never leaves more than allowed', () => {
    for (let allowed = 0; allowed < 5; allowed++) {
      const cut = cutQuestions('A? B? C? D? E?', allowed);
      expect(countQuestions(cut)).toBe(allowed);
    }
  });
});

describe('linear time and the original text', () => {
  const FAST_MS = 500;
  it.each([
    ['a run of ? then x', `${'?'.repeat(200_000)}x`],
    ['a run of fullwidth marks then x', `${'？'.repeat(200_000)}x`],
    ['mixed marks then x', `${'?？'.repeat(100_000)}x`],
    ['marks inside one long URL', `http://x.com/${'a?'.repeat(100_000)}`],
    ['many sentence ends', '. '.repeat(100_000)],
  ])('counts and cuts %s quickly', (_name, text) => {
    const t0 = performance.now();
    countQuestions(text);
    cutQuestions(text, 0);
    expect(performance.now() - t0).toBeLessThan(FAST_MS);
  });

  it('does not cut inside a URL, and never leaves more than allowed', () => {
    const text = 'Visit http://x.com/a?b=1 Who is it?';
    const cut = cutQuestions(text, 0);
    expect(cut).toBe('');
    expect(countQuestions(cut)).toBe(0);
    expect(cutQuestions('See http://x.com/a.b?c=1. Who? Why?', 1)).toBe(
      'See http://x.com/a.b?c=1. Who?',
    );
  });

  it('keeps the kept part as written (no compatibility folding)', () => {
    expect(cutQuestions('Ｔｅａｍ． Who？ What？', 1)).toBe('Ｔｅａｍ． Who？');
  });
});

describe('interviewTask', () => {
  it('has the fixed tool row, no deltas, and the cap with what was asked', () => {
    const task = interviewTask({
      boardKey: 'DEMO',
      conversationId: 'c',
      messageId: 'm',
      asked: 3,
    });
    expect(task).toMatchObject({
      name: INTERVIEW_TASK_NAME,
      tier: 'planner',
      stream: false,
      trigger: { type: 'request', ref: 'm' },
      questionCap: { max: MAX_INTERVIEW_QUESTIONS, asked: 3 },
    });
    expect(task.tools).toEqual(['create_item', 'remember']);
    expect(task.tools).toBe(TASK_TOOLS.interview);
  });

  it('words the loop instructions by what is left', () => {
    expect(questionNote(3, 8)).toContain('at most 3 more');
    expect(questionNote(0, 8)).toContain('all 8 questions are used');
    expect(overCapInstruction(1)).toContain('at most 1 more question in total');
    expect(overCapInstruction(0)).toContain('Do not ask any more');
  });
});
