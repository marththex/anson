import { randomUUID } from 'node:crypto';
import { executeCommand } from '../../src/server/commands/pipeline';
import { commandRegistry } from '../../src/server/commands/registry';
import { systemClock } from '../../src/shared/clock';
import { createTestDb } from '../support/db';
import { withRun } from '../support/runs';
import type { TestDb } from '../support/db';
import { addUser, call, makeApi, newBoardInput, signIn } from '../support/api-harness';
import type { ApiHarness, Res, Session } from '../support/api-harness';

// P3-36: the item reads carry the Anson marker (the item's last_anson_event_id event).

const U = {
  owner: '36000000-0000-4000-8000-000000000001',
  member: '36000000-0000-4000-8000-000000000002',
  viewer: '36000000-0000-4000-8000-000000000003',
};

let db: TestDb;
let api: ApiHarness;
const S = {} as Record<keyof typeof U, Session>;

const get = (s: Session, url: string): Promise<Res> => call(api.app, s, 'GET', url);
const post = (s: Session, url: string, body?: unknown): Promise<Res> =>
  call(api.app, s, 'POST', url, body);

async function applied<T = Record<string, unknown>>(
  s: Session,
  name: string,
  input: unknown,
): Promise<T> {
  const res = await post(s, `/api/boards/MRK/commands/${name}`, { input });
  if (res.statusCode !== 200) throw new Error(`${name}: ${res.statusCode} ${res.body}`);
  return res.json<{ value: T }>().value;
}

async function asAnson(
  name: string,
  input: unknown,
  reason: string,
): Promise<{ ok: boolean; value?: unknown }> {
  const made = await executeCommand(
    name,
    input,
    {
      actor: await withRun(
        db,
        {
          type: 'anson',
          runId: randomUUID(),
          trigger: { type: 'request', ref: '00000000-0000-4000-8000-0000000000aa' },
          reason,
        },
        'MRK',
      ),
      boardKey: 'MRK',
      clock: systemClock,
      requestId: 'req-mark',
      pool: db.app,
    },
    commandRegistry,
  );
  return made;
}

interface Mark {
  eventId: number;
  kind: string;
  reason: string | null;
  trigger: { type: string; ref: string | null } | null;
  undone: boolean;
  superseded: boolean;
  supersededByPerson: boolean;
  undoable: boolean;
}
interface Detail {
  id: string;
  key: string;
  version: number;
  ansonMark: Mark | null;
}

const detail = async (s: Session, key: string): Promise<Detail> =>
  (await get(s, `/api/boards/MRK/items/${key}`)).json<{ item: Detail }>().item;
const listed = async (s: Session): Promise<Detail[]> =>
  (await get(s, '/api/boards/MRK/items?limit=50')).json<{ items: Detail[] }>().items;

beforeAll(async () => {
  db = await createTestDb();
  for (const [name, id] of Object.entries(U)) await addUser(db, id, `${name}36`);
  api = makeApi(db);
  await api.app.ready();
  for (const name of Object.keys(U) as (keyof typeof U)[]) S[name] = await signIn(db, U[name]);
  await post(S.owner, '/api/boards', { input: newBoardInput('MRK') });
  await applied(S.owner, 'member.add', { userId: U.member, role: 'member' });
  await applied(S.owner, 'member.add', { userId: U.viewer, role: 'viewer' });
});

afterAll(async () => {
  await api.app.close();
  await db.drop();
});

describe('the Anson marker in item reads', () => {
  it('is null for an item no one at Anson touched, in the list and the detail', async () => {
    const made = await applied<{ key: string }>(S.member, 'item.create', {
      type: 'task',
      title: 'Human item',
    });
    expect((await detail(S.member, made.key)).ansonMark).toBeNull();
    expect((await listed(S.member)).find((i) => i.key === made.key)?.ansonMark).toBeNull();
  });

  it('says created for Anson’s create, then changed after its next edit, with reason and trigger', async () => {
    const made = (await asAnson(
      'item.create',
      { type: 'task', title: 'Anson item' },
      'Captured from the chat',
    )) as { ok: boolean; value: { value: { itemId: string; key: string } } };
    expect(made.ok).toBe(true);
    const { key, itemId } = made.value.value;
    const first = await detail(S.viewer, key);
    expect(first.ansonMark).toMatchObject({
      kind: 'created',
      reason: 'Captured from the chat',
      trigger: { type: 'request', ref: '00000000-0000-4000-8000-0000000000aa' },
      undone: false,
      superseded: false,
      undoable: true,
    });
    const edit = await asAnson(
      'item.update',
      { itemId, expectedVersion: first.version, changes: { title: 'Anson item, renamed' } },
      'Clearer title',
    );
    expect(edit.ok).toBe(true);
    const again = (await listed(S.viewer)).find((i) => i.key === key);
    expect(again?.ansonMark).toMatchObject({ kind: 'changed', reason: 'Clearer title' });
    expect(again?.ansonMark?.eventId).toBeGreaterThan(first.ansonMark?.eventId ?? 0);
  });

  it('reports undone after undo (the pointer stays) and superseded after a person edits', async () => {
    const made = (await asAnson('item.create', { type: 'task', title: 'To undo' }, 'Draft')) as {
      value: { value: { itemId: string; key: string } };
    };
    const { key, itemId } = made.value.value;
    const before = await detail(S.member, key);
    await applied(S.member, 'undo.event', { eventId: before.ansonMark?.eventId });
    const after = await detail(S.member, key);
    expect(after.ansonMark).toMatchObject({
      eventId: before.ansonMark?.eventId,
      undone: true,
      undoable: false,
    });

    const second = (await asAnson('item.create', { type: 'task', title: 'To edit' }, 'Draft')) as {
      value: { value: { itemId: string; key: string } };
    };
    const edited = second.value.value;
    const d = await detail(S.member, edited.key);
    await applied(S.member, 'item.update', {
      itemId: edited.itemId,
      expectedVersion: d.version,
      changes: { title: 'Edited by a person' },
    });
    const next = await detail(S.member, edited.key);
    expect(next.ansonMark).toMatchObject({ undone: false, superseded: true, undoable: false });
    expect(itemId).not.toBe(edited.itemId);
  });
});

describe('what supersedes the marker (review A M1)', () => {
  async function ansonItem(title: string): Promise<{ key: string; itemId: string }> {
    const made = (await asAnson('item.create', { type: 'task', title }, 'Draft')) as {
      value: { value: { itemId: string; key: string } };
    };
    return made.value.value;
  }

  it('keeps Undo after a comment, and after a person’s comment names no change', async () => {
    const { key, itemId } = await ansonItem('Comment target');
    await applied(S.member, 'comment.add', { itemId, body: 'thanks' });
    expect((await detail(S.member, key)).ansonMark).toMatchObject({
      superseded: false,
      supersededByPerson: false,
      undoable: true,
    });
  });

  it('is superseded by a person’s field change, and says a person did it', async () => {
    const { key, itemId } = await ansonItem('Person edits');
    const d = await detail(S.member, key);
    await applied(S.member, 'item.update', {
      itemId,
      expectedVersion: d.version,
      changes: { title: 'Edited by a person' },
    });
    expect((await detail(S.viewer, key)).ansonMark).toMatchObject({
      superseded: true,
      supersededByPerson: true,
      undoable: false,
    });
  });

  it('is superseded by a system event without blaming a person', async () => {
    const { key, itemId } = await ansonItem('System edits');
    await db.owner.query(
      `insert into events (board_id, occurred_at, entity_type, entity_id, item_id, type,
         actor_type, command_id, undoable, payload)
       select board_id, now(), 'item', id, id, 'item.updated', 'system', gen_random_uuid(), false,
              '{}'::jsonb
         from items where id = $1`,
      [itemId],
    );
    expect((await detail(S.member, key)).ansonMark).toMatchObject({
      superseded: true,
      supersededByPerson: false,
      undoable: false,
    });
  });
});

describe('reason redaction for a reader of no memory (review A M2)', () => {
  const NOTE = 'stories above eight points always need a split first';

  it('hides a reason that quotes a team note from a Viewer, on the list and the detail', async () => {
    await applied(S.owner, 'memory.remember', { kind: 'working_agreement', text: NOTE });
    const quoting = (await asAnson(
      'item.create',
      { type: 'task', title: 'Quoting reason' },
      `Per the team rule ${NOTE}`,
    )) as { value: { value: { key: string } } };
    const plain = (await asAnson(
      'item.create',
      { type: 'task', title: 'Plain reason' },
      'Captured from the chat',
    )) as { value: { value: { key: string } } };
    const q = quoting.value.value.key;
    const p = plain.value.value.key;
    for (const reader of [S.owner, S.member]) {
      expect((await detail(reader, q)).ansonMark?.reason).toContain(NOTE);
      expect((await listed(reader)).find((i) => i.key === q)?.ansonMark?.reason).toContain(NOTE);
    }
    expect((await detail(S.viewer, q)).ansonMark?.reason).toBeNull();
    expect((await listed(S.viewer)).find((i) => i.key === q)?.ansonMark?.reason).toBeNull();
    expect((await detail(S.viewer, p)).ansonMark?.reason).toBe('Captured from the chat');
    expect((await listed(S.viewer)).find((i) => i.key === p)?.ansonMark?.reason).toBe(
      'Captured from the chat',
    );
  });
});
