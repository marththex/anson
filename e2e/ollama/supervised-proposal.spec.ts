import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import { BOARD } from '../support/auth.js';
import type { Api } from '../support/fake-llm-setup.js';
import { ollamaSkipReason } from './config.js';
import {
  boardColumns,
  columnNamed,
  itemColumn,
  knownAssistantIds,
  makeItemIn,
  openFreshThread,
  openOwner,
  proposalsWith,
  requestUntil,
  resetAnsonState,
} from './support.js';

// Scenario 6 (REQ-TEST-04#6, REQ-AUTO-06; design 2.5): in Supervised mode with move_item=ask, the
// same request as scenario 5 leaves the item where it is and makes a pending item.move proposal
// with from and to values. "Needs you" shows it, and Accept applies the move and marks the proposal
// accepted. The item is a fresh one made through the API in To Do. Asserts structure and API state.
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

test('Anson proposes a move in Supervised mode and Accept applies it, with the real model', async () => {
  await resetAnsonState(api, BOARD, { mode: 'supervised', levels: { move_item: 'ask' } });
  const columns = await boardColumns(api, BOARD);
  const todo = columnNamed(columns, 'To Do');
  const review = columnNamed(columns, 'Review');
  const item = await makeItemIn(api, BOARD, todo.id);

  const known = await knownAssistantIds(api, BOARD);
  const proposalsBefore = new Set((await proposalsWith(api, BOARD, 'pending')).map((p) => p.id));
  const mine = async () =>
    (await proposalsWith(api, BOARD, 'pending')).filter(
      (p) => !proposalsBefore.has(p.id) && p.itemKey === item.key,
    );

  await openFreshThread(page, BOARD);
  const result = await requestUntil(page, api, BOARD, known, {
    request: `Move ${item.key} to Review`,
    reply: 'Yes, move it to Review now',
    maxReplies: 2,
    done: async () => (await mine()).length > 0,
    // Supervised proposes: the item must not move before a person accepts.
    unexpected: async () =>
      (await itemColumn(api, BOARD, item.key)).columnId === todo.id
        ? undefined
        : 'the item moved without approval in Supervised mode',
  });
  test.info().annotations.push({
    type: 'supervised-proposal',
    description: `clarifying questions: ${result.questions}, replies sent: ${result.replies}`,
  });
  expect(result.finished, `no proposal after ${result.replies} replies`).toBe(true);

  // Unchanged; one pending item.move proposal with from and to values.
  expect((await itemColumn(api, BOARD, item.key)).columnId).toBe(todo.id);
  const proposals = await mine();
  expect(proposals.length).toBe(1);
  const proposal = proposals[0];
  if (proposal === undefined) throw new Error('unreachable');
  expect(proposal.commandName).toBe('item.move');
  expect(proposal.input.columnId).toBe(review.id);
  expect(proposal.preview).toContainEqual({ field: 'columnId', from: todo.id, to: review.id });

  // "Needs you" shows it; Accept applies it.
  await page.reload();
  await expect(page.getByRole('heading', { name: /^Needs you/, level: 2 })).toBeVisible();
  const card = page.locator('.proposal-card').filter({ hasText: item.key });
  await expect(card).toBeVisible();
  await card
    .getByRole('button', { name: /^Accept/ })
    .first()
    .click();
  await expect
    .poll(async () => (await itemColumn(api, BOARD, item.key)).columnId, { timeout: 30_000 })
    .toBe(review.id);
  await expect
    .poll(async () =>
      (await proposalsWith(api, BOARD, 'accepted')).some((p) => p.id === proposal.id),
    )
    .toBe(true);
  await expect(page.locator('.proposal-card').filter({ hasText: item.key })).toHaveCount(0);

  console.log(
    `supervised-proposal: ${item.key} inSprint=${item.inSprint} questions=${result.questions} replies=${result.replies} previewLines=${proposal.preview.length}`,
  );
});
