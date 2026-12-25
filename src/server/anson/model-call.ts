/**
 * One model call of the loop, with its own wall-clock limit (P3-08 review B L4: keep-alive comments
 * and heartbeats re-arm the HTTP layer's idle timer for ever, so a provider that only ever sends
 * them would hold a run open without end). The call is aborted when the limit passes and reported
 * as `provider_timeout`; a cancel by the person stays a cancel, never a provider failure.
 *
 * Streaming consumers act on the `done` event at once: the stream iterator is finished in the
 * background (the up-to-250 ms keep-alive drain after `done` lets the connection be reused, and
 * must never delay what the person sees; P3-08 review B2 L1).
 */
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import { formatDuration, modelError } from '../providers/errors.js';
import type { ModelError } from '../providers/errors.js';
import type { ModelClient } from '../providers/model-client.js';
import { completeStructured } from '../providers/structured.js';
import type { StructuredSpec } from '../providers/structured.js';
import type { ModelCallConfig, ModelRequest, ModelResponse } from '../providers/types.js';
import type { z } from 'zod';

/** Longest one model call may take in total, whatever it sends meanwhile: 5 minutes. */
export const CALL_WALL_CLOCK_MS = 300_000;

export interface Reply {
  response: ModelResponse;
  /** The validated value of a structured call. */
  value?: unknown;
}

export interface CallParams {
  client: Pick<ModelClient, 'complete' | 'stream'>;
  config: ModelCallConfig;
  request: Omit<ModelRequest, 'signal' | 'responseSchema'>;
  /** Set for a structured call: the reply is parsed and validated against this schema. */
  structured?: StructuredSpec<z.ZodType>;
  /** Set to stream the reply; called with each text delta. Ignored for a structured call. */
  onText?: (delta: string) => void;
  /** The person's cancel signal. */
  signal?: AbortSignal;
  timeoutMs: number;
}

export interface CallOutcome {
  result: Result<Reply, ModelError>;
  latencyMs: number;
}

/** Finishes the iterator without making the caller wait for it. */
function finishInBackground(iterator: AsyncIterator<unknown>): void {
  void (async () => {
    try {
      for (let next = await iterator.next(); next.done !== true; next = await iterator.next()) {
        // Everything after `done` is discarded: only the end of the body matters.
      }
    } catch {
      // The reply was complete; a failure while draining its tail changes nothing.
    }
  })();
}

async function streamReply(
  client: Pick<ModelClient, 'stream'>,
  config: ModelCallConfig,
  request: ModelRequest,
  onText: (delta: string) => void,
): Promise<Result<Reply, ModelError>> {
  const iterator = client.stream(config, request)[Symbol.asyncIterator]();
  for (let next = await iterator.next(); next.done !== true; next = await iterator.next()) {
    const event = next.value;
    if (event.type === 'text') {
      onText(event.delta);
    } else if (event.type === 'done') {
      finishInBackground(iterator);
      return ok({ response: event.response });
    } else if (event.type === 'error') {
      finishInBackground(iterator);
      return err(event.error);
    }
  }
  return err(modelError('provider_bad_output', 'The reply stream ended without a result.'));
}

/** Runs one call under the wall-clock limit. Never rejects for a provider failure. */
export async function callModel(params: CallParams): Promise<CallOutcome> {
  const started = performance.now();
  const limit = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    limit.abort();
  }, params.timeoutMs);
  const signal =
    params.signal === undefined ? limit.signal : AbortSignal.any([params.signal, limit.signal]);
  const request: ModelRequest = { ...params.request, signal };
  let result: Result<Reply, ModelError>;
  try {
    if (params.structured !== undefined) {
      const structured = await completeStructured(
        params.client,
        params.config,
        request,
        params.structured,
      );
      result = structured.ok
        ? ok({ response: structured.value.response, value: structured.value.value })
        : structured;
    } else if (params.onText !== undefined) {
      result = await streamReply(params.client, params.config, request, params.onText);
    } else {
      const whole = await params.client.complete(params.config, request);
      result = whole.ok ? ok({ response: whole.value }) : whole;
    }
  } finally {
    clearTimeout(timer);
  }
  const latencyMs = performance.now() - started;
  if (
    !result.ok &&
    result.error.cancelled === true &&
    timedOut &&
    params.signal?.aborted !== true
  ) {
    const extra =
      result.error.discardedUsage === undefined
        ? {}
        : { discardedUsage: result.error.discardedUsage };
    return {
      result: err(
        modelError(
          'provider_timeout',
          `The model did not finish within ${formatDuration(params.timeoutMs)}.`,
          extra,
        ),
      ),
      latencyMs,
    };
  }
  return { result, latencyMs };
}
