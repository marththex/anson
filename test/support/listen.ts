import type { TestDb } from './db';

/** A dedicated connection that LISTENs on a channel and records the payloads it receives. */
export interface Listener {
  /** Payloads received so far, parsed as JSON. */
  readonly messages: unknown[];
  /** Waits until a message has arrived (or the timeout passes) and returns all received. */
  waitFor(count: number, timeoutMs?: number): Promise<unknown[]>;
  /** After a round trip on the listening connection and a short pause, the messages that arrived:
   * what a test uses to show that nothing was sent. */
  settle(): Promise<unknown[]>;
  stop(): Promise<void>;
}

export async function listen(db: TestDb, channel: string): Promise<Listener> {
  const client = await db.owner.connect();
  const messages: unknown[] = [];
  client.on('notification', (m) => {
    if (m.channel === channel && m.payload !== undefined) {
      messages.push(JSON.parse(m.payload) as unknown);
    }
  });
  await client.query(`LISTEN ${channel}`);
  return {
    messages,
    async waitFor(count, timeoutMs = 3000) {
      const end = Date.now() + timeoutMs;
      while (messages.length < count && Date.now() < end) {
        await client.query('SELECT 1');
        await new Promise((r) => setTimeout(r, 10));
      }
      return [...messages];
    },
    async settle() {
      await client.query('SELECT 1');
      await new Promise((r) => setTimeout(r, 100));
      await client.query('SELECT 1');
      return [...messages];
    },
    async stop() {
      client.removeAllListeners('notification');
      await client.query(`UNLISTEN ${channel}`);
      client.release();
    },
  };
}
