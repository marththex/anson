import Fastify from 'fastify';

describe('fastify app.inject under Jest', () => {
  it('serves a request without a network socket', async () => {
    const app = Fastify();
    app.get('/ping', () => ({ ok: true }));
    const res = await app.inject({ method: 'GET', url: '/ping' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    await app.close();
  });
});
