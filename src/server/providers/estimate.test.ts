import {
  CALIBRATION_MAX,
  CALIBRATION_MIN,
  createCalibration,
  createMemoryCalibrationStore,
  detectTruncation,
  digitFraction,
  effectiveWindow,
  estimateTokens,
  halfWindowRuleFires,
  powerOfTwoRuleFires,
  shouldExclude,
  ratioRuleFires,
  usable,
  type Segment,
  type TruncationCheck,
} from './estimate.js';

describe('estimateTokens', () => {
  it('uses chars/4 for prose and tool schemas, chars/3 for JSON', () => {
    const text = 'a'.repeat(120);
    expect(estimateTokens([{ kind: 'prose', text }])).toBe(30);
    expect(estimateTokens([{ kind: 'tool_schema', text }])).toBe(30);
    expect(estimateTokens([{ kind: 'json', text }])).toBe(40);
  });

  it('keeps tool schemas at chars/4 even when digit-dense', () => {
    expect(estimateTokens([{ kind: 'tool_schema', text: '1'.repeat(120) }])).toBe(30);
  });

  it('treats prose with more than 15% digits as chars/3, exactly 15% as prose', () => {
    const dense = '1'.repeat(16) + 'a'.repeat(84);
    const edge = '1'.repeat(15) + 'a'.repeat(85);
    expect(digitFraction(dense)).toBeCloseTo(0.16);
    expect(estimateTokens([{ kind: 'prose', text: dense }])).toBe(34);
    expect(estimateTokens([{ kind: 'prose', text: edge }])).toBe(25);
  });

  it('is deterministic, sums segments with per-segment ceil, and handles empty input', () => {
    const segments: Segment[] = [
      { kind: 'prose', text: 'hello' },
      { kind: 'json', text: '{"a":1}' },
    ];
    expect(estimateTokens(segments)).toBe(2 + 3);
    expect(estimateTokens(segments)).toBe(estimateTokens(segments));
    expect(estimateTokens([])).toBe(0);
    expect(estimateTokens([{ kind: 'prose', text: '' }])).toBe(0);
    expect(digitFraction('')).toBe(0);
  });
});

describe('calibration', () => {
  it('starts at 1.0 and applies the moving average', () => {
    const cal = createCalibration();
    expect(cal.ratio('chat')).toBe(1);
    expect(cal.calibrate('chat', 1000)).toBe(1000);
    const next = cal.observe('chat', { rawEstimate: 1000, usageInput: 1500, excluded: false });
    expect(next).toBeCloseTo(0.7 * 1 + 0.3 * 1.5);
    expect(cal.calibrate('chat', 1000)).toBeCloseTo(1150);
  });

  it('keeps tiers separate', () => {
    const cal = createCalibration();
    cal.observe('chat', { rawEstimate: 100, usageInput: 150, excluded: false });
    expect(cal.ratio('triage')).toBe(1);
  });

  it('clamps to 0.7 to 2.0', () => {
    const cal = createCalibration();
    for (let i = 0; i < 50; i++) {
      cal.observe('a', { rawEstimate: 100, usageInput: 1000, excluded: false });
      cal.observe('b', { rawEstimate: 100, usageInput: 1, excluded: false });
    }
    expect(cal.ratio('a')).toBe(CALIBRATION_MAX);
    expect(cal.ratio('b')).toBe(CALIBRATION_MIN);
  });

  it('ignores excluded calls and invalid numbers', () => {
    const cal = createCalibration();
    cal.observe('t', { rawEstimate: 100, usageInput: 200, excluded: true });
    cal.observe('t', { rawEstimate: 0, usageInput: 200, excluded: false });
    cal.observe('t', { rawEstimate: 100, usageInput: 0, excluded: false });
    cal.observe('t', { rawEstimate: Number.NaN, usageInput: 5, excluded: false });
    expect(cal.ratio('t')).toBe(1);
  });

  it('uses an injected store', () => {
    const store = createMemoryCalibrationStore();
    store.set('t', 1.4);
    const cal = createCalibration(store);
    expect(cal.ratio('t')).toBe(1.4);
    cal.observe('t', { rawEstimate: 100, usageInput: 100, excluded: false });
    expect(store.get('t')).toBeCloseTo(0.7 * 1.4 + 0.3);
  });

  it('excludes a call that tripped a truncation rule', () => {
    const cal = createCalibration();
    const raw = 9000;
    const usageInput = 8194;
    const rule = detectTruncation({
      usageInput,
      calibratedEstimate: cal.calibrate('t', raw),
      effectiveWindow: 16384,
    });
    expect(rule).not.toBeNull();
    cal.observe('t', { rawEstimate: raw, usageInput, excluded: shouldExclude(rule) });
    expect(cal.ratio('t')).toBe(1);
  });
});

describe('effectiveWindow and usable', () => {
  it('takes the smaller of context_window and detected_context', () => {
    expect(effectiveWindow(16384, null)).toBe(16384);
    expect(effectiveWindow(16384, 12000)).toBe(12000);
    expect(effectiveWindow(16384, 32768)).toBe(16384);
  });

  it('subtracts output and a 10% margin', () => {
    expect(usable(16384, 2048)).toBe(Math.floor(16384 - 2048 - 1638.4));
    expect(usable(10000, 1000)).toBe(8000);
  });

  it('clamps negative results to 0 and handles output larger than the window', () => {
    expect(usable(4096, 4000)).toBe(0);
    expect(usable(4096, 10000)).toBe(0);
    expect(usable(0, 0)).toBe(0);
  });
});

describe('truncation rules', () => {
  const base: TruncationCheck = {
    usageInput: 5000,
    calibratedEstimate: 5000,
    effectiveWindow: 16384,
  };

  it('fires none for a matching count', () => {
    expect(detectTruncation(base)).toBeNull();
  });

  it('ratio rule: far below a large estimate, not below 2,000 estimate', () => {
    expect(detectTruncation({ ...base, usageInput: 3000 })).toBe('ratio');
    expect(ratioRuleFires({ ...base, usageInput: 3500 })).toBe(false); // exactly 0.7
    expect(detectTruncation({ ...base, calibratedEstimate: 2000, usageInput: 100 })).toBeNull();
  });

  it('half-window rule: window/2 + 2 with a larger estimate', () => {
    expect(
      detectTruncation({ usageInput: 8194, calibratedEstimate: 9000, effectiveWindow: 16384 }),
    ).toBe('half_window');
    expect(
      detectTruncation({ usageInput: 8200, calibratedEstimate: 9000, effectiveWindow: 16384 }),
    ).toBe('half_window');
    expect(
      detectTruncation({ usageInput: 8194, calibratedEstimate: 8300, effectiveWindow: 16384 }),
    ).toBeNull();
  });

  it('power-of-two rule: near 2^k with the estimate at 60% of the window', () => {
    const check = { usageInput: 4100, calibratedEstimate: 5000, effectiveWindow: 8192 };
    expect(powerOfTwoRuleFires(check)).toBe(true);
    expect(powerOfTwoRuleFires({ ...check, usageInput: 4104 })).toBe(true);
    expect(powerOfTwoRuleFires({ ...check, usageInput: 4105 })).toBe(false);
    expect(powerOfTwoRuleFires({ ...check, usageInput: 4090 })).toBe(true);
    // estimate below 60% of window (4,915)
    expect(powerOfTwoRuleFires({ ...check, calibratedEstimate: 4800 })).toBe(false);
    // estimate not more than 5% above
    expect(powerOfTwoRuleFires({ ...check, calibratedEstimate: 4300 })).toBe(false);
    // k below 11
    expect(
      powerOfTwoRuleFires({ usageInput: 1024, calibratedEstimate: 1500, effectiveWindow: 2000 }),
    ).toBe(false);
  });

  it('is not skipped when a large cached_tokens is reported (usage.input stays the full count)', () => {
    // Fake-shaped usage: Ollama reports cached_tokens close to the whole prompt even when truncated.
    const usage = { input: 8194, cached: 8000 };
    const withCache = detectTruncation({
      usageInput: usage.input,
      cachedTokens: usage.cached,
      calibratedEstimate: 9000,
      effectiveWindow: 16384,
    });
    expect(withCache).not.toBeNull();
    expect(
      detectTruncation({
        usageInput: 3000,
        cachedTokens: 2900,
        calibratedEstimate: 5000,
        effectiveWindow: 16384,
      }),
    ).toBe('ratio');
    expect(
      detectTruncation({
        usageInput: 8195,
        cachedTokens: 8000,
        calibratedEstimate: 9700,
        effectiveWindow: 16000,
      }),
    ).toBe('power_of_two');
  });

  it('handles an infinite window without throwing', () => {
    expect(
      detectTruncation({ usageInput: 4100, calibratedEstimate: 5000, effectiveWindow: Infinity }),
    ).toBeNull();
  });
});

describe('review follow-ups', () => {
  it('calibrate rounds up', () => {
    const cal = createCalibration();
    cal.observe('t', { rawEstimate: 100, usageInput: 150, excluded: false }); // 1.15
    expect(cal.calibrate('t', 1000)).toBe(1150);
    expect(cal.calibrate('t', 1001)).toBe(1152); // 1151.15
  });

  it('reset returns a tier to 1.0 and leaves others alone', () => {
    const store = createMemoryCalibrationStore();
    const cal = createCalibration(store);
    cal.observe('a', { rawEstimate: 100, usageInput: 200, excluded: false });
    cal.observe('b', { rawEstimate: 100, usageInput: 200, excluded: false });
    cal.reset('a');
    expect(cal.ratio('a')).toBe(1);
    expect(store.get('a')).toBeUndefined();
    expect(cal.ratio('b')).toBeGreaterThan(1);
  });

  it('observe ignores Infinity', () => {
    const cal = createCalibration();
    cal.observe('t', { rawEstimate: Infinity, usageInput: 100, excluded: false });
    cal.observe('t', { rawEstimate: 100, usageInput: Infinity, excluded: false });
    expect(cal.ratio('t')).toBe(1);
  });

  it('shouldExclude covers rules and overflow', () => {
    expect(shouldExclude(null)).toBe(false);
    expect(shouldExclude('ratio')).toBe(true);
    expect(shouldExclude(null, true)).toBe(true);
  });

  it('effectiveWindow ignores a bad detected_context', () => {
    expect(effectiveWindow(16384, 0)).toBe(16384);
    expect(effectiveWindow(16384, -5)).toBe(16384);
    expect(effectiveWindow(16384, Number.NaN)).toBe(16384);
    expect(effectiveWindow(16384, Infinity)).toBe(16384);
  });

  it('usable returns 0 for bad input', () => {
    expect(usable(Number.NaN, 100)).toBe(0);
    expect(usable(Infinity, 100)).toBe(0);
    expect(usable(-10, 0)).toBe(0);
    expect(usable(1000, Number.NaN)).toBe(0);
    expect(usable(1000, -1)).toBe(0);
    expect(usable(1000, 0)).toBe(900);
  });

  it('ratio rule boundary: 2000 does not fire, 2001 does', () => {
    expect(
      ratioRuleFires({ usageInput: 100, calibratedEstimate: 2000, effectiveWindow: 16384 }),
    ).toBe(false);
    expect(
      ratioRuleFires({ usageInput: 100, calibratedEstimate: 2001, effectiveWindow: 16384 }),
    ).toBe(true);
  });

  it('half-window tolerance: +-8 fires, +-9 does not', () => {
    const at = (usageInput: number) =>
      halfWindowRuleFires({ usageInput, calibratedEstimate: 9000, effectiveWindow: 16384 });
    expect(at(8194 - 8)).toBe(true);
    expect(at(8194 + 8)).toBe(true);
    expect(at(8194 - 9)).toBe(false);
    expect(at(8194 + 9)).toBe(false);
  });

  it('5% edge: exactly 1.05 x usage does not fire, just above does', () => {
    expect(
      halfWindowRuleFires({ usageInput: 8000, calibratedEstimate: 8400, effectiveWindow: 16000 }),
    ).toBe(false);
    expect(
      halfWindowRuleFires({ usageInput: 8000, calibratedEstimate: 8401, effectiveWindow: 16000 }),
    ).toBe(true);
    expect(
      powerOfTwoRuleFires({ usageInput: 8192, calibratedEstimate: 8602, effectiveWindow: 10000 }),
    ).toBe(true);
    expect(
      powerOfTwoRuleFires({ usageInput: 8192, calibratedEstimate: 8601.6, effectiveWindow: 10000 }),
    ).toBe(false);
  });

  it('power-of-two at 2048 (k = 11) fires, 1024 does not', () => {
    expect(
      powerOfTwoRuleFires({ usageInput: 2048, calibratedEstimate: 2800, effectiveWindow: 4000 }),
    ).toBe(true);
    expect(
      powerOfTwoRuleFires({ usageInput: 1024, calibratedEstimate: 1400, effectiveWindow: 2000 }),
    ).toBe(false);
  });

  it('digit-dense JSON stays chars/3', () => {
    expect(estimateTokens([{ kind: 'json', text: '1'.repeat(90) }])).toBe(30);
  });
});
