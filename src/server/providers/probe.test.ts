import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_PROBE_BUDGET_MS,
  MAX_PROBE_TOKENS,
  PROBE_COST_WARNING,
  probeThreshold,
  PROBE_NONE_CAPPED_WARNING_TEMPLATE,
  PROBE_REJECTED_NONE_CAPPED_WARNING_TEMPLATE,
  probeNoneCappedWarning,
  PROBE_REJECTED_NONE_WARNING_TEMPLATE,
  PROBE_REJECTED_WARNING_TEMPLATE,
  PROBE_CALL_TIMEOUT_MS,
  boundedTimeoutMs,
  probeCallTimeoutMs,
  probeRejectedNoneWarning,
  probeRejectedWarning,
  PROBE_CUT_WARNING_TEMPLATE,
  PROBE_NONE_WARNING_TEMPLATE,
  detectedContextAfterChange,
  probeContext,
  probeCutWarning,
  probeMargin,
  probeNoneWarning,
  probePrompt,
  probeSize,
} from './probe.js';
import type { ProbeOptions } from './probe.js';
import { contextOverflowReply, errorReply, textReply } from '../../../test/support/fake-llm';
import type { FakeLlmScript, RecordedRequest } from '../../../test/support/fake-llm';
import { FORMAT_CASES, createRuntimeHarness } from '../../../test/support/provider-runtime';
import type { FormatCase, RuntimeSetup } from '../../../test/support/provider-runtime';

describe('probe sizes (D4-L3)', () => {
  it('uses a margin of max(256, 3% of the window), rounded up', () => {
    expect(probeMargin(1024)).toBe(256);
    expect(probeMargin(8192)).toBe(256);
    expect(probeMargin(16384)).toBe(492);
    expect(probeMargin(32768)).toBe(984);
    expect(probeMargin(131072)).toBe(3933);
  });

  it('sizes the probes at the window shares minus the margin', () => {
    expect(probeSize(16384)).toBe(15892);
    expect(probeSize(32768, 100)).toBe(31784);
    expect(probeSize(32768, 75)).toBe(23592);
    expect(probeSize(32768, 50)).toBe(15400);
    expect(probeSize(32768, 25)).toBe(7208);
    expect(probeSize(1024, 25)).toBe(0);
  });

  it('builds the same prompt every time: the word, repeated', () => {
    expect(probePrompt(3)).toBe(' the the the');
    expect(probePrompt(5000)).toBe(probePrompt(5000));
    expect(probePrompt(0)).toBe('');
  });

  it('has a time budget of five minutes by default', () => {
    expect(DEFAULT_PROBE_BUDGET_MS).toBe(300_000);
  });
});

describe('probeThreshold (the 90% pass line)', () => {
  it('is 90% of the size rounded down to a whole token', () => {
    expect(probeThreshold(15892)).toBe(14302);
    expect(probeThreshold(100)).toBe(90);
    expect(probeThreshold(10)).toBe(9);
    expect(probeThreshold(7700)).toBe(6930);
    expect(probeThreshold(1)).toBe(0);
  });
});

describe('boundedTimeoutMs and probeCallTimeoutMs', () => {
  it('uses a positive number, cut to the timer maximum, and the fallback for anything else', () => {
    expect(boundedTimeoutMs(5000, 9)).toBe(5000);
    expect(boundedTimeoutMs(undefined, 9)).toBe(9);
    expect(boundedTimeoutMs(Number.NaN, 9)).toBe(9);
    expect(boundedTimeoutMs(0, 9)).toBe(9);
    expect(boundedTimeoutMs(-1, 9)).toBe(9);
    expect(boundedTimeoutMs(Number.POSITIVE_INFINITY, 9)).toBe(2_147_483_647);
    expect(boundedTimeoutMs(2 ** 40, 9)).toBe(2_147_483_647);
  });

  it('gives one probe call at least ten minutes, or the provider timeout if that is longer', () => {
    expect(PROBE_CALL_TIMEOUT_MS).toBe(600_000);
    expect(probeCallTimeoutMs(120_000)).toBe(600_000);
    expect(probeCallTimeoutMs(900_000)).toBe(900_000);
    expect(probeCallTimeoutMs(10_000_000)).toBe(3_600_000);
  });
});

describe('warning texts', () => {
  it('fills the number into every place of the template', () => {
    expect(probeCutWarning(15400)).toBe(
      'The server cut the prompt; its context is at least 15,400 tokens. Raise OLLAMA_CONTEXT_LENGTH (32768 or more) or set context_window to about 15,400.',
    );
    expect(probeRejectedWarning(15400)).toBe(
      'The server refused the prompt as too long; its context is at least 15,400 tokens. Set context_window to about 15,400.',
    );
    expect(probeRejectedNoneWarning(8192)).toContain(
      'refused the prompt as too long at every size',
    );
    expect(probeNoneWarning(8192)).toContain(
      'under 25% of the context_window setting (8,192 tokens)',
    );
  });

  it('are quoted word for word in design 9.7 (the design and the code agree)', () => {
    const design = readFileSync(join(process.cwd(), 'docs', 'design.md'), 'utf8');
    expect(design).toContain(PROBE_COST_WARNING);
    expect(design).toContain(PROBE_NONE_CAPPED_WARNING_TEMPLATE.replaceAll('{n}', 'N'));
    expect(design).toContain(PROBE_REJECTED_NONE_CAPPED_WARNING_TEMPLATE.replaceAll('{n}', 'N'));
    expect(design).toContain(PROBE_REJECTED_WARNING_TEMPLATE.replaceAll('{n}', 'N'));
    expect(design).toContain(PROBE_REJECTED_NONE_WARNING_TEMPLATE.replaceAll('{n}', 'N'));
    expect(design).toContain(PROBE_CUT_WARNING_TEMPLATE.replaceAll('{n}', 'N'));
    expect(design).toContain(PROBE_NONE_WARNING_TEMPLATE.replaceAll('{n}', 'N'));
  });
});

describe('detectedContextAfterChange', () => {
  const before = { providerId: 'p1', model: 'm', contextWindow: 32768 };

  it('keeps the stored lower bound while the mapping is the same', () => {
    expect(detectedContextAfterChange(15400, before, { ...before })).toBe(15400);
    expect(detectedContextAfterChange(null, before, { ...before })).toBeNull();
  });

  it.each([
    ['provider', { providerId: 'p2' }],
    ['model', { model: 'other' }],
    ['context_window', { contextWindow: 16384 }],
  ])('clears it when the %s changes', (_name, change) => {
    expect(detectedContextAfterChange(15400, before, { ...before, ...change })).toBeNull();
  });
});

describe.each(FORMAT_CASES)('probeContext: $name', (format: FormatCase) => {
  const harness = createRuntimeHarness();
  afterEach(() => harness.cleanup());

  const provider = { settings: format.settings };
  const answer: FakeLlmScript = { reply: textReply('the') };

  function options(
    s: RuntimeSetup,
    contextWindow: number,
    extra: Partial<ProbeOptions> = {},
  ): ProbeOptions {
    return { client: s.runtime.client, config: s.fx.config, contextWindow, ...extra };
  }

  const sent = (s: RuntimeSetup): RecordedRequest[] => s.server.requests;

  it('passes on the first call when the server window equals the setting (D4-M1)', async () => {
    const s = await harness.setup({ scripts: [answer], window: 16384 }, provider);
    const report = await probeContext(options(s, 16384));
    expect(report).toMatchObject({
      requested: 15892,
      ok: true,
      step: 100,
      detectedContext: null,
      calls: 1,
    });
    expect(report.reported).toBeGreaterThanOrEqual(0.9 * 15892);
    expect(report.reported).toBeLessThanOrEqual(16384);
    expect(report.warn).toBeUndefined();
    expect(report.detected).toBeUndefined();
    expect(sent(s)).toHaveLength(1);
    // The prompt sent is `window - margin` tokens of " the".
    expect(sent(s)[0]?.lastUser).toBe(probePrompt(15892));
  });

  it('asks for one output token (the Responses adapter raises it to the API minimum of 16)', async () => {
    const s = await harness.setup({ scripts: [answer], window: 16384 }, provider);
    await probeContext(options(s, 16384));
    const limit = format.limitOf(sent(s)[0]?.body as Record<string, unknown>);
    expect(limit).toBe(format.name === 'Responses' ? 16 : 1);
  });

  describe('the 90% threshold', () => {
    /** A reply that reports `promptTokens(size)` for the prompt it was sent, whatever its real size. */
    const reporting = (promptTokens: (size: number) => number): FakeLlmScript => ({
      reply: (request) =>
        textReply('the', { usage: { promptTokens: promptTokens(request.lastUser.length / 4) } }),
    });

    it('passes the first probe at exactly floor(0.9 x size) tokens', async () => {
      const s = await harness.setup({ scripts: [reporting(probeThreshold)] }, provider);
      const report = await probeContext(options(s, 16384));
      expect(report).toMatchObject({ ok: true, reported: 14302, calls: 1, step: 100 });
    });

    it('steps down when one token short, at every step', async () => {
      // 75% (11,796 tokens) is one short too; the 50% size (7,700) reports exactly its threshold.
      const s = await harness.setup(
        {
          scripts: [
            reporting((size) => (size === 7700 ? probeThreshold(size) : probeThreshold(size) - 1)),
          ],
        },
        provider,
      );
      const report = await probeContext(options(s, 16384));
      expect(report).toMatchObject({
        ok: false,
        reported: 14301,
        step: 50,
        detected: 7700,
        calls: 3,
      });
    });

    it('fails every step when each is one token short', async () => {
      const s = await harness.setup(
        { scripts: [reporting((size) => probeThreshold(size) - 1)] },
        provider,
      );
      const report = await probeContext(options(s, 16384));
      expect(report).toMatchObject({ ok: false, calls: 4, detectedContext: null });
    });
  });

  it('steps down to the 50% size when a truncating server has half the setting (D4-M1)', async () => {
    const s = await harness.setup({ scripts: [answer], window: 16384 }, provider);
    const report = await probeContext(options(s, 32768));
    expect(report.ok).toBe(false);
    expect(report.requested).toBe(31784);
    // The first probe was cut: the server reported about window/2 + 2, which is not stored.
    expect(report.reported).toBe(8194);
    expect(report.step).toBe(50);
    expect(report.detected).toBe(15400);
    expect(report.detectedContext).toBe(15400);
    expect(report.detected).toBeGreaterThanOrEqual(12000);
    expect(report.detected).toBeLessThanOrEqual(16384);
    expect(report.warn).toBe(probeCutWarning(15400));
    expect(report.warn).toContain('OLLAMA_CONTEXT_LENGTH');
    expect(report.calls).toBe(3);
    expect(sent(s)).toHaveLength(3);
  });

  it('stores the size sent, not what the server reported, even when it reported more', async () => {
    const s = await harness.setup({ scripts: [answer], window: 20000 }, provider);
    const report = await probeContext(options(s, 32768));
    expect(report.detected).toBe(15400);
    expect(report.reported).toBe(10002);
    expect(report.step).toBe(50);
  });

  it.each([
    [30000, 75],
    [17000, 50],
    [9000, 25],
  ])('with a real window of %i tokens, the first passing step is %i%%', async (window, step) => {
    const s = await harness.setup({ scripts: [answer], window }, provider);
    const report = await probeContext(options(s, 32768));
    expect(report.ok).toBe(false);
    expect(report.step).toBe(step);
    expect(report.detectedContext).toBe(probeSize(32768, step as 75 | 50 | 25));
  });

  it('makes four calls and stores nothing when no step passes, clearing an older value', async () => {
    const s = await harness.setup({ scripts: [answer], window: 2000 }, provider);
    const report = await probeContext(options(s, 32768));
    expect(report).toMatchObject({ ok: false, calls: 4, detectedContext: null });
    expect(report.detected).toBeUndefined();
    expect(report.step).toBeUndefined();
    expect(report.warn).toBe(probeNoneWarning(8192));
    expect(report.warn).toContain('under 25%');
    expect(sent(s)).toHaveLength(4);
    const prompts = sent(s).map((r) => r.lastUser.length / ' the'.length);
    expect(prompts).toEqual([31784, 23592, 15400, 7208]);
  });

  it('treats a context-overflow error like a cut prompt and steps down', async () => {
    const tooLong: FakeLlmScript = {
      name: 'too-long',
      match: { where: (r) => r.promptTokens > 20000 },
      reply: contextOverflowReply(16384),
    };
    const s = await harness.setup({ scripts: [tooLong, answer] }, provider);
    const report = await probeContext(options(s, 32768));
    expect(report).toMatchObject({
      ok: false,
      reported: 0,
      step: 50,
      detectedContext: 15400,
      calls: 3,
    });
    expect(report.error).toBeUndefined();
    expect(report.cause).toBe('rejected');
    expect(report.warn).toBe(probeRejectedWarning(15400));
    expect(report.warn).not.toContain('OLLAMA');
  });

  it('says the provider refused the prompt when it does so at every size', async () => {
    const refuses: FakeLlmScript = { reply: contextOverflowReply(1000) };
    const s = await harness.setup({ scripts: [refuses] }, provider);
    const report = await probeContext(options(s, 32768));
    expect(report).toMatchObject({ ok: false, calls: 4, detectedContext: null, cause: 'rejected' });
    expect(report.warn).toBe(probeRejectedNoneWarning(8192));
  });

  it('says the prompt was cut (the Ollama text) when the server reports a short count', async () => {
    const s = await harness.setup({ scripts: [answer], window: 16384 }, provider);
    const report = await probeContext(options(s, 32768));
    expect(report.cause).toBe('cut');
    expect(report.warn).toContain('OLLAMA_CONTEXT_LENGTH');
    const small = await harness.setup({ scripts: [answer], window: 1500 }, provider);
    expect((await probeContext(options(small, 32768))).cause).toBe('cut');
  });

  it('calls it a cut as soon as one failed size was a cut, not a refusal', async () => {
    const refusesBig: FakeLlmScript = {
      match: { where: (r) => r.promptTokens > 30000 },
      reply: contextOverflowReply(30000),
    };
    const s = await harness.setup({ scripts: [refusesBig, answer], window: 16384 }, provider);
    const report = await probeContext(options(s, 32768));
    // 31,784 refused, 23,592 cut (8,194 reported), 15,400 fits.
    expect(report).toMatchObject({ step: 50, detected: 15400, cause: 'cut' });
  });

  it('has no cause when the first probe passes or no verdict is reached', async () => {
    const ok = await harness.setup({ scripts: [answer], window: 16384 }, provider);
    expect(await probeContext(options(ok, 16384))).not.toHaveProperty('cause');
    const bad = await harness.setup({ scripts: [{ reply: errorReply(401) }] }, provider);
    expect(await probeContext(options(bad, 16384))).not.toHaveProperty('cause');
  });

  it('stops on an authentication error and leaves the stored value alone', async () => {
    const s = await harness.setup({ scripts: [{ reply: errorReply(401) }] }, provider);
    const report = await probeContext(options(s, 32768));
    expect(report.ok).toBe(false);
    expect(report.calls).toBe(1);
    expect(report.error).toMatch(/401|authenticat|rejected|key/i);
    expect(report).not.toHaveProperty('detectedContext');
    expect(report.cancelled).toBeUndefined();
    expect(sent(s)).toHaveLength(1);
  });

  it('stops on a server error without retrying the large prompt', async () => {
    const s = await harness.setup(
      { scripts: [{ reply: errorReply(503, { message: 'down' }) }] },
      { ...provider, settings: { ...format.settings, maxRetries: 3 } },
    );
    const report = await probeContext(options(s, 16384));
    expect(report.calls).toBe(1);
    expect(report.error).toBeDefined();
    expect(sent(s)).toHaveLength(1);
  });

  it('reports no verdict when the provider does not say how many tokens it read', async () => {
    const s = await harness.setup(
      { scripts: [{ reply: textReply('the', { usage: { promptTokens: 0 } }) }] },
      provider,
    );
    const report = await probeContext(options(s, 16384));
    expect(report.ok).toBe(false);
    expect(report.error).toMatch(/did not report how many tokens/);
    expect(report).not.toHaveProperty('detectedContext');
    expect(report.calls).toBe(1);
  });

  it('reads the usage of a reasoning model that spent its one output token thinking', async () => {
    const s = await harness.setup(
      { scripts: [{ reply: { text: '', finish: 'length' } }], window: 16384 },
      provider,
    );
    const report = await probeContext(options(s, 16384));
    expect(report).toMatchObject({ ok: true, step: 100, calls: 1, detectedContext: null });
    expect(report.error).toBeUndefined();
    // The huge prompt is not sent again with a doubled limit.
    expect(s.server.requests).toHaveLength(1);
  });

  it('sends no extra request at any step when every reply is empty and cut at the limit', async () => {
    const s = await harness.setup(
      { scripts: [{ reply: { text: '', finish: 'length' } }], window: 2000 },
      provider,
    );
    const report = await probeContext(options(s, 32768));
    expect(report.calls).toBe(4);
    expect(s.server.requests).toHaveLength(4);
  });

  it('uses the size given for the first probe and skips steps that are not smaller', async () => {
    const s = await harness.setup({ scripts: [answer], window: 16384 }, provider);
    const report = await probeContext(options(s, 16384), 5000);
    expect(report).toMatchObject({ requested: 5000, ok: true, calls: 1 });
    // Only 5,000 tokens were shown to fit: the whole window is not verified, so nothing is stored
    // or cleared.
    expect(report).not.toHaveProperty('detectedContext');
    expect(report.step).toBeUndefined();
    const failing = await harness.setup({ scripts: [answer], window: 2000 }, provider);
    const cut = await probeContext(options(failing, 16384), 5000);
    // 75% (11,796) and 50% (7,700) are not smaller than 5,000; only the 25% size (3,604) is tried.
    expect(cut.calls).toBe(2);
    expect(failing.server.requests.map((r) => r.lastUser.length / 4)).toEqual([5000, 3604]);
  });

  it.each([1e10, 1.5, 0, -5, Number.NaN, Number.POSITIVE_INFINITY, MAX_PROBE_TOKENS + 1])(
    'returns an error, not a throw, for a size of %s',
    async (size) => {
      const s = await harness.setup({ scripts: [answer] }, provider);
      const report = await probeContext(options(s, 16384), size);
      expect(report).toMatchObject({ ok: false, calls: 0 });
      expect(report.error).toMatch(/probe size/);
      expect(report).not.toHaveProperty('detectedContext');
      expect(s.server.requests).toHaveLength(0);
    },
  );

  it('caps a huge window at the largest probe, and a pass there changes nothing stored', async () => {
    const s = await harness.setup({ scripts: [answer] }, provider);
    const report = await probeContext(options(s, 10_000_000));
    expect(report).toMatchObject({ requested: MAX_PROBE_TOKENS, ok: true, calls: 1 });
    expect(report).not.toHaveProperty('detectedContext');
    expect(report.step).toBeUndefined();
    expect(s.server.requests[0]?.lastUser).toBe(probePrompt(MAX_PROBE_TOKENS));
  });

  it('still steps down from the capped size when a 10M setting meets a 1.2M server', async () => {
    const s = await harness.setup({ scripts: [answer], window: 1_200_000 }, provider);
    const report = await probeContext(options(s, 10_000_000));
    // 2,000,000 and 1,500,000 are cut; 1,000,000 fits.
    expect(report).toMatchObject({ ok: false, step: 50, detected: 1_000_000, calls: 3 });
    expect(report.detectedContext).toBe(1_000_000);
    expect(report.warn).toBe(probeCutWarning(1_000_000));
    expect(s.server.requests.map((r) => r.lastUser.length / 4)).toEqual([
      MAX_PROBE_TOKENS,
      1_500_000,
      1_000_000,
    ]);
  });

  it('says the context is under the smallest size tried when a capped probe fits nowhere', async () => {
    const s = await harness.setup({ scripts: [answer], window: 1000 }, provider);
    const report = await probeContext(options(s, 10_000_000));
    expect(report).toMatchObject({ ok: false, calls: 4, detectedContext: null });
    expect(report.warn).toBe(probeNoneCappedWarning(500_000));
    expect(report.warn).not.toContain('25%');
  });

  it('does not treat an explicit size as capped, even with a window above the cap', async () => {
    const s = await harness.setup({ scripts: [answer], window: 1_200_000 }, provider);
    const report = await probeContext(options(s, 10_000_000), 1_500_000);
    // Only the window-derived steps below 1,500,000 would follow; there are none (all capped at
    // 2,000,000), so the probe ends after its one call. A capped run would step down to 1,125,000.
    expect(report).toMatchObject({
      requested: 1_500_000,
      ok: false,
      calls: 1,
      detectedContext: null,
    });
    expect(s.server.requests).toHaveLength(1);
  });

  it('refuses a window that is not a whole number, without any call', async () => {
    const s = await harness.setup({ scripts: [answer] }, provider);
    for (const window of [Number.NaN, 1.5, 1e300, Number.POSITIVE_INFINITY]) {
      const report = await probeContext(options(s, window));
      expect(report).toMatchObject({ ok: false, calls: 0 });
      expect(report.error).toBeDefined();
    }
    expect(s.server.requests).toHaveLength(0);
  });

  it('refuses a window too small to probe, without any call', async () => {
    const s = await harness.setup({ scripts: [answer] }, provider);
    const report = await probeContext(options(s, 100));
    expect(report.ok).toBe(false);
    expect(report.error).toMatch(/too small/);
    expect(report.calls).toBe(0);
    expect(sent(s)).toHaveLength(0);
    expect((await probeContext(options(s, Number.NaN))).calls).toBe(0);
  });

  it('stops when the time budget runs out, with no verdict', async () => {
    const s = await harness.setup(
      { scripts: [{ reply: textReply('the', { delayMs: 3000 }) }] },
      provider,
    );
    const report = await probeContext(options(s, 16384, { timeBudgetMs: 120 }));
    expect(report).toMatchObject({ ok: false, timedOut: true, calls: 1 });
    expect(report.cancelled).toBeUndefined();
    expect(report).not.toHaveProperty('detectedContext');
    expect(report.ms).toBeLessThan(2500);
  });

  it.each([Number.NaN, 0, -1, Number.POSITIVE_INFINITY, 2 ** 40])(
    'takes a time budget of %s as a defined value, not a throw',
    async (timeBudgetMs) => {
      const s = await harness.setup({ scripts: [answer], window: 16384 }, provider);
      const report = await probeContext(options(s, 16384, { timeBudgetMs }));
      expect(report).toMatchObject({ ok: true, calls: 1 });
      expect(report.timedOut).toBeUndefined();
    },
  );

  it('waits for a slow server past the provider timeout (a probe call has at least ten minutes)', async () => {
    const s = await harness.setup(
      { scripts: [{ reply: textReply('the', { delayMs: 400 }) }], window: 16384 },
      { ...provider, settings: { ...format.settings, timeoutMs: 100 } },
    );
    const report = await probeContext(options(s, 16384));
    expect(report).toMatchObject({ ok: true, calls: 1 });
    expect(report.error).toBeUndefined();
  });

  it('is still bounded by its time budget on a slow server', async () => {
    const s = await harness.setup(
      { scripts: [{ reply: textReply('the', { delayMs: 3000 }) }] },
      { ...provider, settings: { ...format.settings, timeoutMs: 100 } },
    );
    const report = await probeContext(options(s, 16384, { timeBudgetMs: 150 }));
    expect(report.timedOut).toBe(true);
  });

  it('stops when cancelled during a call', async () => {
    const s = await harness.setup(
      { scripts: [{ reply: textReply('the', { hang: true }) }] },
      provider,
    );
    const controller = new AbortController();
    const running = probeContext(options(s, 16384, { signal: controller.signal }));
    for (let i = 0; i < 500 && s.server.requests.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    controller.abort();
    const report = await running;
    expect(report).toMatchObject({ ok: false, cancelled: true, calls: 1 });
    expect(report.timedOut).toBeUndefined();
    expect(report).not.toHaveProperty('detectedContext');
  });

  it('makes no further call once cancelled between steps', async () => {
    const controller = new AbortController();
    const cutThenCancel: FakeLlmScript = {
      reply: () => {
        controller.abort();
        return textReply('the');
      },
    };
    const s = await harness.setup({ scripts: [cutThenCancel], window: 2000 }, provider);
    const report = await probeContext(options(s, 32768, { signal: controller.signal }));
    expect(report).toMatchObject({ ok: false });
    expect(s.server.requests).toHaveLength(1);
    expect(report).not.toHaveProperty('detectedContext');
  });

  it('does not start when already cancelled', async () => {
    const s = await harness.setup({ scripts: [answer] }, provider);
    const controller = new AbortController();
    controller.abort();
    const report = await probeContext(options(s, 16384, { signal: controller.signal }));
    expect(report).toMatchObject({ cancelled: true, calls: 0 });
    expect(s.server.requests).toHaveLength(0);
  });

  it('keeps prompts, replies and the key out of the report', async () => {
    const s = await harness.setup(
      { scripts: [{ reply: textReply('SECRET-REPLY-TEXT') }], window: 16384 },
      provider,
    );
    const report = await probeContext(options(s, 32768));
    const text = JSON.stringify(report);
    expect(text).not.toContain('the the');
    expect(text).not.toContain('SECRET-REPLY-TEXT');
    expect(text).not.toContain('sk-test');
  });
});
