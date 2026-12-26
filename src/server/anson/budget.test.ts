import {
  BUDGET_DAY_TOKENS,
  BUDGET_RUN_TOKENS,
  budgetSetInput,
} from '../../shared/commands/autonomy.js';
import type { ModelRequest, ModelUsage } from '../providers/types.js';
import {
  MAX_CHARGED_TOKENS,
  budgetNotice,
  callEstimate,
  checkBudget,
  chargeUsage,
  estimateOutputTokens,
  estimateRequest,
  requestSegments,
  sumUsage,
  tokenCount,
  usageTotal,
} from './budget.js';

const request = (over: Partial<ModelRequest> = {}): ModelRequest => ({
  system: 'sys',
  messages: [],
  reasoningEffort: 'low',
  maxOutputTokens: 100,
  ...over,
});

describe('requestSegments', () => {
  it('counts prose, tool results and call arguments as JSON, and definitions at four characters', () => {
    const segments = requestSegments(
      request({
        messages: [
          { role: 'user', content: 'hello' },
          {
            role: 'assistant',
            text: 'let me look',
            toolCalls: [
              { id: 'c1', name: 'read_note', arguments: { topic: 'x' } },
              { id: 'c2', name: 'raw', arguments: '{"a":1}' },
            ],
            reasoning: [{ type: 'reasoning' }],
          },
          { role: 'tool', callId: 'c1', content: '{"ok":true}' },
        ],
        tools: [{ name: 'read_note', description: 'd', parameters: { type: 'object' } }],
        responseSchema: { name: 's', schema: { type: 'object' } },
      }),
    );
    expect(segments.map((s) => s.kind)).toEqual([
      'prose',
      'prose',
      'prose',
      'json',
      'json',
      'json',
      'json',
      'json',
      'json',
      'tool_schema',
      'tool_schema',
    ]);
    expect(segments.some((s) => s.text === '{"topic":"x"}')).toBe(true);
    expect(segments.some((s) => s.text === '{"a":1}')).toBe(true);
  });

  it('estimates deterministically and adds the output room in callEstimate', () => {
    const r = request({ messages: [{ role: 'user', content: 'x'.repeat(400) }] });
    expect(estimateRequest(r)).toBe(estimateRequest(r));
    expect(estimateRequest(r)).toBeGreaterThanOrEqual(100);
    expect(callEstimate(250, 100)).toBe(350);
    expect(callEstimate(250, -5)).toBe(250);
  });
});

describe('checkBudget', () => {
  const limits = { runTokens: 1000, dayTokens: 3000 };

  it('is strict: landing exactly on a budget is allowed, one more token is not', () => {
    expect(checkBudget({ run: 900, day: 0 }, 100, limits)).toBeNull();
    expect(checkBudget({ run: 900, day: 0 }, 101, limits)).toEqual({
      scope: 'run',
      limit: 1000,
      used: 900,
      estimate: 101,
    });
    expect(checkBudget({ run: 0, day: 2900 }, 100, limits)).toBeNull();
    expect(checkBudget({ run: 0, day: 2900 }, 101, limits)).toMatchObject({ scope: 'day' });
  });

  it('names the run budget when both are crossed', () => {
    expect(checkBudget({ run: 1000, day: 3000 }, 1, limits)).toMatchObject({ scope: 'run' });
  });

  it('stops everything on a zero budget', () => {
    expect(checkBudget({ run: 0, day: 0 }, 1, { runTokens: 0, dayTokens: 10 })).toMatchObject({
      scope: 'run',
    });
  });
});

describe('charging usage', () => {
  const reported: ModelUsage = { input: 120, output: 30, cached: 100, estimated: false };

  it("charges the provider's numbers as reported", () => {
    expect(chargeUsage(reported, { input: 1, output: 1 })).toEqual({
      input: 120,
      output: 30,
      cached: 100,
      estimated: false,
    });
  });

  it('charges the estimate, flagged, when the provider sent none', () => {
    expect(
      chargeUsage({ input: 0, output: 0, cached: 0, estimated: true }, { input: 400, output: 60 }),
    ).toEqual({ input: 400, output: 60, cached: 0, estimated: true });
  });

  it('sums charges and keeps the flag if any of them is estimated', () => {
    const a = { input: 10, output: 5, cached: 2, estimated: false };
    const b = { input: 20, output: 1, cached: 0, estimated: true };
    expect(sumUsage([a, b])).toEqual({ input: 30, output: 6, cached: 2, estimated: true });
    expect(sumUsage([])).toEqual({ input: 0, output: 0, cached: 0, estimated: false });
    expect(usageTotal(sumUsage([a, b]))).toBe(36);
  });

  it('estimates the output of a reply from its text and calls', () => {
    expect(estimateOutputTokens('', [])).toBe(0);
    expect(estimateOutputTokens('abcdefgh', [])).toBe(2);
    expect(
      estimateOutputTokens('', [
        { name: 'abc', arguments: { a: 1 } },
        { name: 'abc', arguments: '{"b":2}' },
      ]),
    ).toBe(1 + 3 + 1 + 3);
  });
});

describe('budgetNotice', () => {
  const stop = (scope: 'run' | 'day') => ({ scope, limit: 1500, used: 1400, estimate: 600 });

  it('says what stopped the run, what was kept and what was left, with counts only', () => {
    const run = budgetNotice(stop('run'), { steps: 2, writes: 1 });
    expect(run).toContain('after 2 steps');
    expect(run).toContain('this run reached its token budget (1500 tokens, 1400 used)');
    expect(run).toContain('1 change was already made and stays');
    expect(run).toContain('rest of the task was not done');
    expect(run).toContain('per-run budget');
    const day = budgetNotice(stop('day'), { steps: 0, writes: 0 });
    expect(day).toContain('after 0 steps');
    expect(day).toContain('for today');
    expect(day).toContain('Nothing was changed on the board.');
    expect(day).toContain('daily budget');
    expect(budgetNotice(stop('run'), { steps: 1, writes: 3 })).toContain(
      '3 changes were already made and stay (you can undo them',
    );
    expect(budgetNotice(stop('run'), { steps: 1, writes: 3 })).toContain('after 1 step because');
  });
});

describe('tokenCount and bounded charges (review B L1)', () => {
  it('rounds, clamps below zero and above the bound, and survives non-numbers', () => {
    expect(tokenCount(12.5)).toBe(13);
    expect(tokenCount(12.4)).toBe(12);
    expect(tokenCount(-3)).toBe(0);
    expect(tokenCount(2 ** 31)).toBe(MAX_CHARGED_TOKENS);
    expect(tokenCount(Number.POSITIVE_INFINITY)).toBe(MAX_CHARGED_TOKENS);
    expect(tokenCount(Number.NaN)).toBe(0);
    expect(MAX_CHARGED_TOKENS).toBeLessThan(2 ** 31);
  });

  it('applies to reported usage and to the estimate alike', () => {
    expect(
      chargeUsage(
        { input: 10.5, output: 3e9, cached: -1, estimated: false },
        { input: 1, output: 1 },
      ),
    ).toEqual({ input: 11, output: MAX_CHARGED_TOKENS, cached: 0, estimated: false });
    expect(
      chargeUsage(
        { input: 0, output: 0, cached: 0, estimated: true },
        { input: 7.2, output: 1e12 },
      ),
    ).toEqual({ input: 7, output: MAX_CHARGED_TOKENS, cached: 0, estimated: true });
  });
});

describe('budget settings keep the run token sums inside a Postgres integer (P3-31, P3-20 B2)', () => {
  const INT_MAX = 2_147_483_647;

  it('accepts the bounds and refuses a value above them', () => {
    const ok = {
      runTokens: BUDGET_RUN_TOKENS.max,
      dayTokens: BUDGET_DAY_TOKENS.max,
    };
    expect(budgetSetInput.safeParse(ok).success).toBe(true);
    expect(budgetSetInput.safeParse({ ...ok, runTokens: BUDGET_RUN_TOKENS.max + 1 }).success).toBe(
      false,
    );
    expect(budgetSetInput.safeParse({ ...ok, dayTokens: BUDGET_DAY_TOKENS.max + 1 }).success).toBe(
      false,
    );
    expect(BUDGET_RUN_TOKENS.max).toBe(2_000_000);
    expect(BUDGET_DAY_TOKENS.max).toBe(200_000_000);
  });

  it('keeps tokens_in, tokens_out and their sum below the integer limit at the bounds', () => {
    // A run stops once its total passes the budget, so only calls that were already in flight add
    // to it: at most one crossing call, and a sub-task child charged to its caller adds another.
    // Each call is clamped per field (`MAX_CHARGED_TOKENS`). Eight clamped calls of in and out are
    // a safe over-count of that.
    const worstRunTotal = BUDGET_RUN_TOKENS.max + 8 * 2 * MAX_CHARGED_TOKENS;
    expect(worstRunTotal).toBeLessThan(INT_MAX);
    // `tokens_in + tokens_out` of one run and the largest day sum (a bigint in SQL, but also cast
    // from int addition) stay inside an integer too.
    expect(BUDGET_DAY_TOKENS.max + 2 * MAX_CHARGED_TOKENS).toBeLessThan(INT_MAX);
    // The per-call clamp is what makes the arithmetic above hold.
    expect(tokenCount(3e9)).toBe(MAX_CHARGED_TOKENS);
    expect(tokenCount(Infinity)).toBe(MAX_CHARGED_TOKENS);
  });
});
