import { applyCapabilities, mergeCapabilities, tierColumnChanges } from './capabilities.js';
import type { TierRow } from './config.js';

function tier(extra: Partial<TierRow> = {}): TierRow {
  return {
    tier: 'writer',
    provider_id: '3c1b9d1e-7a0e-4a52-9d8f-111111111111',
    model: 'm',
    reasoning_effort: 'low',
    max_output_tokens: 1024,
    context_window: 32768,
    json_schema_mode: null,
    detected_context: null,
    reasoning_effort_supported: null,
    created_at: new Date(0),
    updated_at: new Date(0),
    ...extra,
  };
}

describe('mergeCapabilities', () => {
  it('is empty for no reports and keeps a lone report as it is', () => {
    expect(mergeCapabilities([])).toEqual({});
    expect(
      mergeCapabilities([{ toolCallsReliable: false, jsonSchemaMode: 'native', streaming: 'sse' }]),
    ).toEqual({ toolCallsReliable: false, jsonSchemaMode: 'native', streaming: 'sse' });
  });

  it('is reliable only if every tested model is', () => {
    expect(mergeCapabilities([{ toolCallsReliable: true }, { toolCallsReliable: true }])).toEqual({
      toolCallsReliable: true,
    });
    expect(mergeCapabilities([{ toolCallsReliable: true }, { toolCallsReliable: false }])).toEqual({
      toolCallsReliable: false,
    });
    // A report that learned nothing does not make it unreliable, and does not make it reliable.
    expect(mergeCapabilities([{}, { toolCallsReliable: true }])).toEqual({
      toolCallsReliable: true,
    });
  });

  it('takes the most restrictive schema mode and stream format', () => {
    expect(
      mergeCapabilities([
        { jsonSchemaMode: 'native', streaming: 'sse' },
        { jsonSchemaMode: 'prompt_only', streaming: 'ndjson' },
      ]),
    ).toEqual({ jsonSchemaMode: 'prompt_only', streaming: 'ndjson' });
    expect(
      mergeCapabilities([
        { jsonSchemaMode: 'failed' },
        { jsonSchemaMode: 'native', streaming: 'none' },
        { streaming: 'sse' },
      ]),
    ).toEqual({ jsonSchemaMode: 'failed', streaming: 'none' });
  });
});

describe('applyCapabilities', () => {
  it('keeps the old value of a field the test did not learn', () => {
    const stored = {
      toolCallsReliable: true,
      jsonSchemaMode: 'native',
      streaming: 'sse',
      other: 1,
    };
    const { value, changed } = applyCapabilities(stored, { jsonSchemaMode: 'prompt_only' });
    expect(value).toEqual({
      toolCallsReliable: true,
      jsonSchemaMode: 'prompt_only',
      streaming: 'sse',
      other: 1,
    });
    expect(changed).toBe(1);
    expect(stored.jsonSchemaMode).toBe('native');
  });

  it('counts only fields whose value differs', () => {
    expect(applyCapabilities({ streaming: 'sse' }, { streaming: 'sse' }).changed).toBe(0);
    expect(applyCapabilities({}, {}).changed).toBe(0);
    expect(
      applyCapabilities(
        {},
        { toolCallsReliable: false, jsonSchemaMode: 'failed', streaming: 'none' },
      ).changed,
    ).toBe(3);
  });
});

describe('tierColumnChanges', () => {
  it('stores supported true and false, and only when they differ', () => {
    expect(tierColumnChanges(tier(), { reasoningEffortSupported: false })).toEqual({
      reasoning_effort_supported: false,
    });
    expect(
      tierColumnChanges(tier({ reasoning_effort_supported: false }), {
        reasoningEffortSupported: true,
      }),
    ).toEqual({ reasoning_effort_supported: true });
    expect(
      tierColumnChanges(tier({ reasoning_effort_supported: true }), {
        reasoningEffortSupported: true,
      }),
    ).toEqual({});
  });

  it('stores native and prompt_only schema modes and nothing else', () => {
    expect(tierColumnChanges(tier(), { jsonSchemaMode: 'native' })).toEqual({
      json_schema_mode: 'native',
    });
    expect(
      tierColumnChanges(tier({ json_schema_mode: 'prompt_only' }), { jsonSchemaMode: 'native' }),
    ).toEqual({ json_schema_mode: 'native' });
    const failed = { jsonSchemaMode: 'failed' } as unknown as Parameters<
      typeof tierColumnChanges
    >[1];
    expect(tierColumnChanges(tier(), failed)).toEqual({});
  });

  it('a number stores, null clears, an absent field leaves detected_context', () => {
    expect(tierColumnChanges(tier(), { detectedContext: 8192 })).toEqual({
      detected_context: 8192,
    });
    expect(tierColumnChanges(tier({ detected_context: 8192 }), { detectedContext: null })).toEqual({
      detected_context: null,
    });
    expect(tierColumnChanges(tier({ detected_context: 8192 }), {})).toEqual({});
    expect(
      tierColumnChanges(tier({ detected_context: 8192 }), { detectedContext: undefined }),
    ).toEqual({});
    expect(tierColumnChanges(tier({ detected_context: null }), { detectedContext: null })).toEqual(
      {},
    );
  });

  it('ignores a detected_context the table would refuse', () => {
    for (const bad of [0, -5, 1.5, Number.NaN, 10_000_001]) {
      expect(tierColumnChanges(tier(), { detectedContext: bad })).toEqual({});
    }
  });
});

describe('applyCapabilities testedAt (P3-31)', () => {
  const at = new Date('2026-12-25T10:00:00.000Z');

  it('stores the time of a test that learned something, and counts only learned fields', () => {
    const result = applyCapabilities({}, { toolCallsReliable: true }, at);
    expect(result.value).toEqual({ toolCallsReliable: true, testedAt: '2026-12-25T10:00:00.000Z' });
    expect(result.changed).toBe(1);
    expect(result.stamped).toBe(true);
  });

  it('replaces an older time, and says stamped only when the time differs', () => {
    const stored = { streaming: 'sse', testedAt: '2026-12-24T10:00:00.000Z' };
    const later = applyCapabilities(stored, { streaming: 'sse' }, at);
    expect(later).toMatchObject({ changed: 0, stamped: true });
    expect(later.value.testedAt).toBe('2026-12-25T10:00:00.000Z');
    const same = applyCapabilities(later.value, { streaming: 'sse' }, at);
    expect(same).toMatchObject({ changed: 0, stamped: false });
  });

  it('leaves the stored time alone when the test learned nothing or no time is given', () => {
    const stored = { testedAt: '2026-12-24T10:00:00.000Z' };
    expect(applyCapabilities(stored, {}, at)).toEqual({
      value: stored,
      changed: 0,
      stamped: false,
    });
    expect(applyCapabilities({}, { streaming: 'sse' }).value).toEqual({ streaming: 'sse' });
  });
});
