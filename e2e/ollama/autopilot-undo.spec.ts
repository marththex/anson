import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import { BOARD } from '../support/auth.js';
import type { Api } from '../support/fake-llm-setup.js';
import { ollamaSkipReason } from './config.js';
import {
  boardColumns,
  columnNamed,
  ansonEventsSummary,
  eventsAfter,
  itemColumn,
  knownAssistantIds,
  latestEventId,
  makeItemIn,
  openFreshThread,
  openOwner,
  proposalsWith,
  requestUntil,
  resetAnsonState,
} from './support.js';

// Scenario 5 (REQ-TEST-04#5, REQ-AUTO-05, REQ-AUTO-07, REQ-CMD-07; design 2.5): in Autopilot with
// move_item=auto, "Move DEMO-n to Review" moves a fresh To Do item (made through the API, so no
// other spec or earlier attempt touched it). The API shows it in Review, "What Anson did" lists the
// change with a reason, Undo puts it back in To Do, and the events feed holds an event with undoOf
// set that points at Anson's move. Asserts structure and API state, never wording.
test.skip(ollamaSkipReason() !== undefined, ollamaSkipReason() ?? '');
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

test('Anson moves an item in Autopilot and Undo puts it back, with the real model', async () => {
  await resetAnsonState(api, BOARD, { mode: 'autopilot', levels: { move_item: 'auto' } });
  const columns = await boardColumns(api, BOARD);
  const todo = columnNamed(columns, 'To Do');
  const review = columnNamed(columns, 'Review');
  expect(columns[0]?.id, 'To Do is the first column').toBe(todo.id);
  const item = await makeItemIn(api, BOARD, todo.id);
  expect((await itemColumn(api, BOARD, item.key)).columnId).toBe(todo.id);

  // Snapshots first, so a retry cannot pass on what an earlier attempt left behind.
  const known = await knownAssistantIds(api, BOARD);
  const lastEvent = await latestEventId(api, BOARD);
  const proposalsBefore = new Set((await proposalsWith(api, BOARD, 'pending')).map((p) => p.id));

  await openFreshThread(page, BOARD);
  const result = await requestUntil(page, api, BOARD, known, {
    request: `Move ${item.key} to Review`,
    reply: 'Yes, move it to Review now',
    maxReplies: 2,
    done: async () => (await itemColumn(api, BOARD, item.key)).columnId === review.id,
    // Autopilot applies: a new pending proposal means the level was not honoured.
    unexpected: async () => {
      const now = await proposalsWith(api, BOARD, 'pending');
      if (now.some((p) => !proposalsBefore.has(p.id))) {
        return `the run left a pending proposal instead of moving the item (${await ansonEventsSummary(api, BOARD, lastEvent)})`;
      }
      const stray = (await eventsAfter(api, BOARD, lastEvent)).filter(
        (e) => e.actor.type === 'anson' && e.itemKey !== item.key,
      );
      return stray.length > 0
        ? `Anson changed another item: ${await ansonEventsSummary(api, BOARD, lastEvent)}`
        : undefined;
    },
  });
  test.info().annotations.push({
    type: 'autopilot-move',
    description: `clarifying questions: ${result.questions}, replies sent: ${result.replies}`,
  });
  expect(
    result.finished,
    `the item did not move after ${result.replies} replies; Anson's events: ${await ansonEventsSummary(api, BOARD, lastEvent)}`,
  ).toBe(true);
  expect((await itemColumn(api, BOARD, item.key)).columnName).toBe('Review');

  // Anson's event: a move of this item, with a reason, a run, and the request as the trigger.
  const moves = (await eventsAfter(api, BOARD, lastEvent, 'item.moved')).filter(
    (e) => e.itemKey === item.key && e.actor.type === 'anson',
  );
  expect(moves.length, 'Anson moved the item once').toBe(1);
  const move = moves[0];
  if (move === undefined) throw new Error('unreachable');
  expect((move.reason ?? '').trim().length).toBeGreaterThan(0);
  expect(move.runId).not.toBeNull();
  expect(move.trigger?.type).toBe('request');
  expect(move.undoOf).toBeNull();

  // "What Anson did" lists the change with its reason.
  await page.reload();
  await expect(page.getByRole('heading', { name: 'What Anson did', level: 2 })).toBeVisible();
  const card = page.locator('.run-card').filter({ hasText: `(${item.key})` });
  await expect(card).toBeVisible();
  await expect(card.getByText(/^Why: \S/).first()).toBeVisible();

  // Undo of the change puts the item back in its first column.
  const undo = card.getByRole('button', { name: new RegExp(`^Undo: .*\\(${item.key}\\)`) });
  await undo.click();
  await expect
    .poll(async () => (await itemColumn(api, BOARD, item.key)).columnId, { timeout: 30_000 })
    .toBe(todo.id);
  const undos = (await eventsAfter(api, BOARD, lastEvent)).filter((e) => e.undoOf !== null);
  expect(undos.map((e) => e.undoOf)).toContain(move.id);
  expect(undos.find((e) => e.undoOf === move.id)?.itemKey).toBe(item.key);

  console.log(
    `autopilot-undo: ${item.key} inSprint=${item.inSprint} questions=${result.questions} replies=${result.replies} moveEvent=${move.id}`,
  );
});
