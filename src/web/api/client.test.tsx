import { fakeResponse } from './fakeResponse.js';
import { act, render, screen } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { ApiClient, useLatest } from './client.js';

interface Deferred {
  resolve: (body: unknown, status?: number) => void;
}

function mockFetch(): { calls: Array<{ url: string; init: RequestInit }>; pending: Deferred[] } {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const pending: Deferred[] = [];
  globalThis.fetch = jest.fn((url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Promise<Response>((resolve) => {
      pending.push({
        resolve: (body, status = 200) => resolve(fakeResponse(body, status)),
      });
    });
  }) as unknown as typeof fetch;
  return { calls, pending };
}

describe('ApiClient', () => {
  it('sends the CSRF header on unsafe methods only', async () => {
    const { calls, pending } = mockFetch();
    const client = new ApiClient();
    client.setCsrfToken('tok-1');
    const post = client.post('/api/x', { a: 1 });
    pending[0]?.resolve({ done: true });
    await post;
    const get = client.get('/api/y');
    pending[1]?.resolve({});
    await get;
    const postHeaders = calls[0]?.init.headers as Record<string, string>;
    const getHeaders = calls[1]?.init.headers as Record<string, string>;
    expect(postHeaders['X-CSRF-Token']).toBe('tok-1');
    expect(postHeaders['Content-Type']).toBe('application/json');
    expect(calls[0]?.init.body).toBe('{"a":1}');
    expect(getHeaders['X-CSRF-Token']).toBeUndefined();
  });

  it('maps an error body to a typed failure', async () => {
    const { pending } = mockFetch();
    const client = new ApiClient();
    const promise = client.post('/api/x', {});
    pending[0]?.resolve(
      {
        error: {
          code: 'validation_failed',
          message: 'Bad',
          fields: [{ path: 'a', message: 'no' }],
          requestId: 'r',
        },
      },
      422,
    );
    const result = await promise;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
      expect(result.error.fields).toEqual([{ path: 'a', message: 'no' }]);
    }
  });

  it('maps a non-JSON failure to internal', async () => {
    globalThis.fetch = jest.fn(() => Promise.resolve(fakeResponse('<html>', 502)));
    const result = await new ApiClient().get('/api/x');
    expect(!result.ok && result.error.code).toBe('internal');
  });
});

function Probe({ id, client }: { id: string; client: ApiClient }): React.ReactNode {
  const begin = useLatest();
  const [text, setText] = useState('none');
  useEffect(() => {
    const current = begin();
    void client.get<{ v: string }>(`/api/${id}`).then((r) => {
      if (current() && r.ok) setText(r.value.v);
    });
  }, [id, client, begin]);
  return <p>{text}</p>;
}

describe('useLatest', () => {
  it('ignores a stale response that arrives after a newer one', async () => {
    const { pending } = mockFetch();
    const client = new ApiClient();
    const { rerender } = render(<Probe id="one" client={client} />);
    rerender(<Probe id="two" client={client} />);
    await act(() => {
      pending[1]?.resolve({ v: 'new' });
      return Promise.resolve();
    });
    await act(() => {
      pending[0]?.resolve({ v: 'old' });
      return Promise.resolve();
    });
    expect(screen.getByText('new')).toBeInTheDocument();
    expect(screen.queryByText('old')).not.toBeInTheDocument();
  });

  it('ignores responses after unmount', async () => {
    const { pending } = mockFetch();
    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { unmount } = render(<Probe id="one" client={new ApiClient()} />);
    unmount();
    await act(() => {
      pending[0]?.resolve({ v: 'late' });
      return Promise.resolve();
    });
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });
});
