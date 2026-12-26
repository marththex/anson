import { api } from './client.js';

describe('api.openStream', () => {
  it('reports an unreachable server as an error, and rethrows an abort', async () => {
    globalThis.fetch = () => Promise.reject(new TypeError('network'));
    const result = await api.openStream('/x', {}, new AbortController().signal);
    expect(result.ok).toBe(false);
    const aborted = new AbortController();
    aborted.abort();
    await expect(api.openStream('/x', {}, aborted.signal)).rejects.toThrow('network');
  });

  it('turns an error answer without a JSON body into an internal error', async () => {
    globalThis.fetch = (() =>
      Promise.resolve({
        ok: false,
        status: 502,
        text: () => Promise.resolve('<html>'),
      })) as unknown as typeof fetch;
    const result = await api.openStream('/x', {}, new AbortController().signal);
    expect(!result.ok && result.error.code).toBe('internal');
  });
});
