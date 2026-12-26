import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import { BOARD } from '../support/auth.js';
import type { Api } from '../support/fake-llm-setup.js';
import { ollamaSkipReason } from './config.js';
import {
  knownAssistantIds,
  openOwner,
  resetAnsonState,
  usedTokens,
  waitForFinishedRun,
} from './support.js';

// Scenario 2 (REQ-TEST-04#3, REQ-DRAFT-02, REQ-CMD-08, REQ-CHAT-08; design 2.5): in Autopilot with
// draft_story=auto, the request "Draft a story for exporting the sprint report as CSV" ends with a
// story created by Anson: 3 to 8 criteria, a title of at most 200 characters, an event with a
// non-empty reason and the trigger `request`, and the Anson marker in the Backlog. Asserts structure
// and API state, never wording. It also exercises the merged data block of Chat Completions
// (design 7.5): a model that did not treat it as data would not call the tool.
test.skip(ollamaSkipReason() !== undefined, ollamaSkipReason() ?? '');
// Up to three runs (a request and at most 2 replies), each with several model calls.
test.setTimeout(900_000);

let context: BrowserContext;
let page: Page;
let api: Api;

test.beforeAll(async ({ browser }) => {
  ({ context, page, api } = await openOwner(browser));
});
test.afterAll(async () => {
  await context.close();
});

const REQUEST = 'Draft a story for exporting the sprint report as CSV';
const REPLY = 'Use reasonable assumptions and create it';
const MAX_REPLIES = 2;

interface FeedEvent {
  id: number;
  type: string;
  itemKey: string | null;
  actor: { type: string };
  trigger: { type: string; ref: string | null } | null;
  reason: string | null;
  runId: string | null;
}
interface ListedItem {
  id: string;
  key: string;
  type: string;
  title: string;
  criteria: { total: number };
  ansonMark?: { kind: string; reason: string | null; trigger: { type: string } | null } | null;
}

async function latestEventId(): Promise<number> {
  const feed = await api.get<{ items: FeedEvent[] }>(`/api/boards/${BOARD}/events?limit=1`);
  return feed.items[0]?.id ?? 0;
}

/** Items that Anson created after `after` (event id), oldest first. */
async function createdByAnson(after: number): Promise<FeedEvent[]> {
  const feed = await api.get<{ items: FeedEvent[] }>(
    `/api/boards/${BOARD}/events?actor=anson&type=item.created&after=${after}&limit=50`,
  );
  return feed.items.filter((e) => e.itemKey !== null).reverse();
}

async function pendingProposals(): Promise<number> {
  const list = await api.get<{ items: unknown[] }>(
    `/api/boards/${BOARD}/proposals?status=pending&limit=200`,
  );
  return list.items.length;
}

async function send(text: string): Promise<void> {
  const box = page.getByRole('textbox', { name: 'Message Anson' });
  await expect(box).toBeEnabled();
  await box.fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(
    page.getByRole('log', { name: 'Conversation with Anson' }).getByText(text, { exact: true }),
  ).toBeVisible();
}

test('Anson drafts a story on request in Autopilot with the real model', async () => {
  // Own setup: Autopilot, and draft_story=auto, which also clears the drafting warm-up (design 8.2).
  await resetAnsonState(api, BOARD, { mode: 'autopilot', levels: { draft_story: 'auto' } });
  const autonomy = await api.get<{ mode: string; warmup: { done: boolean } }>(
    `/api/boards/${BOARD}/autonomy`,
  );
  expect(autonomy.mode).toBe('autopilot');
  expect(autonomy.warmup.done).toBe(true);

  // Snapshots first, so a retry cannot pass on what an earlier attempt left behind.
  const known = await knownAssistantIds(api, BOARD);
  const lastEvent = await latestEventId();
  const tokensBefore = await usedTokens(api, BOARD);

  await page.goto(`/b/${BOARD}`);
  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();
  const fresh = page.getByRole('button', { name: 'New thread', exact: true });
  await expect(page.getByRole('textbox', { name: 'Message Anson' })).toBeEnabled();
  if (await fresh.isEnabled()) await fresh.click();

  let created: FeedEvent[] = [];
  let replies = 0;
  let questions = 0;
  const proposalsBefore = await pendingProposals();
  await send(REQUEST);
  for (;;) {
    const fresh = await waitForFinishedRun(page, api, BOARD, known);
    for (const m of fresh) known.add(m.id);
    created = await createdByAnson(lastEvent);
    if (created.length > 0) break;
    // No item was created. Fail fast on what is not a clarifying question: a pending proposal
    // (Anson should have applied it) or a run that ended without text (an error or a stop).
    expect(await pendingProposals(), 'the run left a pending proposal instead of a story').toBe(
      proposalsBefore,
    );
    const last = fresh.at(-1);
    expect(
      (last?.text ?? '').trim().length > 0 && last?.partial === undefined,
      'the run ended with no answer text and no story (an error, a stop or an empty reply)',
    ).toBe(true);
    // The run ended with text and nothing else: a clarifying question (REQ-DRAFT-01). Answer it, at
    // most twice.
    questions += 1;
    if (replies >= MAX_REPLIES) break;
    replies += 1;
    await send(REPLY);
  }
  test.info().annotations.push({
    type: 'draft',
    description: `clarifying questions: ${questions}, replies sent: ${replies}`,
  });
  expect(
    created.length,
    `Anson created no item after ${replies} replies to ${questions} questions`,
  ).toBeGreaterThanOrEqual(1);

  // The run is over: the new items are in the API. Read every item Anson created and take the first
  // story (an epic or a task made alongside is ignored, but counted).
  const items: { event: FeedEvent; item: ListedItem }[] = [];
  for (const e of created) {
    if (e.itemKey === null) continue;
    const listed = await api.get<{ items: ListedItem[] }>(
      `/api/boards/${BOARD}/items?q=${encodeURIComponent(e.itemKey)}&limit=10`,
    );
    const found = listed.items.find((i) => i.key === e.itemKey);
    if (found !== undefined) items.push({ event: e, item: found });
  }
  const story = items.find((x) => x.item.type === 'story');
  expect(
    story,
    `Anson created ${items.length} item(s) of types ${items.map((x) => x.item.type).join(', ')} but no story`,
  ).toBeDefined();
  if (story === undefined) throw new Error('unreachable');
  const { event, item } = story;
  expect(event.actor.type).toBe('anson');
  expect((event.reason ?? '').trim().length).toBeGreaterThan(0);
  expect(event.trigger?.type).toBe('request');
  expect(event.runId).not.toBeNull();
  expect(item.title.trim().length).toBeGreaterThan(0);
  expect(item.title.length).toBeLessThanOrEqual(200);
  expect(item.criteria.total).toBeGreaterThanOrEqual(3);
  expect(item.criteria.total).toBeLessThanOrEqual(8);
  expect(item.ansonMark?.kind).toBe('created');
  expect((item.ansonMark?.reason ?? '').trim().length).toBeGreaterThan(0);
  expect(item.ansonMark?.trigger?.type).toBe('request');

  // Structure only (no model text), so the run log shows how the model behaved.
  console.log(
    `draft-story: ${item.key} questions=${questions} replies=${replies} criteria=${item.criteria.total} titleLength=${item.title.length} itemsCreated=${created.length}`,
  );

  // The model call was recorded against the board's budget.
  expect(await usedTokens(api, BOARD)).toBeGreaterThan(tokensBefore);

  // The Backlog shows the Anson marker on the new story's row.
  await page.goto(`/b/${BOARD}/backlog`);
  await expect(page.getByRole('heading', { name: 'Backlog', level: 1 })).toBeVisible();
  const row = page.locator(`.backlog-row[data-item-id="${item.id}"]`);
  await expect(row).toBeVisible();
  await expect(row.getByRole('button', { name: 'Created by Anson' })).toBeVisible();
  await expect(row.locator('button.anson-marker')).toBeVisible();
});
