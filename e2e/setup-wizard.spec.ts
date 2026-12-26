import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { startE2eServer } from '../scripts/e2e-server.js';
import type { E2eServer } from '../scripts/e2e-server.js';
import { freePort } from '../scripts/embedded-pg.js';
import { axeBothSchemes } from './support/axe.js';
import { FAKE_MODEL, fakeRequests, scriptFake } from './support/fake-llm-setup.js';
import type { FakeScript } from './support/fake-llm-setup.js';
import { makeShot } from './support/shot.js';

// First-run setup wizard (design 2.6; REQ-ACC-09, REQ-DRAFT-05). Runs against the throwaway server in
// project `chromium` and against ANSON_BASE_URL in project `smoke` (the Docker Compose app).
// In `chromium` the spec starts its own fresh server (a fresh instance is used up by one run, so each
// `--repeat-each` pass gets a new one) with a fake model server: step 2 connects it and step 5 runs
// the interview against scripted replies. Without it (the smoke project: the container cannot reach
// a fake) those parts skip and step 2 is skipped, as before. A separate (non-serial) test starts one more fresh
// server, without a model, for the "model skipped" run.
const shot = makeShot('setup-wizard');
const shotModel = makeShot('setup-model');
const shotInterview = makeShot('setup-interview');
const CODE_PATTERN = /Anson setup code: ([A-Z0-9]{4}-[A-Z0-9]{4})/;
const smoke = Boolean(process.env.ANSON_BASE_URL);
const NO_FAKE =
  'needs the fake model server of the throwaway servers (not reachable in the smoke run)';
// Set in beforeAll: the fresh server's URL, and its fake model server (provider base URL, ends in /v1).
let baseURL = process.env.ANSON_BASE_URL;
let fakeUrl: string | undefined;
let fresh: E2eServer | undefined;
const PROVIDER = 'Fake model (wizard)';

const BOARD = { name: 'Wizard Team', key: 'WIZ', extraColumn: 'QA' };
const SKIP_BOARD = { name: 'Manual Team', key: 'MAN' };
const GUEST = {
  displayName: 'Gus Guest',
  username: 'gus',
  password: 'another long passphrase here',
};

const USER = {
  displayName: 'Una Tester',
  username: 'una',
  email: 'una@example.com',
  password: 'correct horse battery staple',
};

test.beforeAll(async () => {
  if (smoke) return;
  test.setTimeout(240_000); // starting a server (embedded Postgres, migrations) takes a while
  fresh = await startE2eServer({
    build: false, // global setup built the app
    seedDemo: false,
    label: 'wizard',
    port: undefined,
    fakeLlmPort: await freePort(),
    setupCodeFile: undefined,
  });
  baseURL = fresh.baseUrl;
  fakeUrl = fresh.fakeLlmUrl;
});
test.afterAll(async () => {
  await fresh?.stop();
  fresh = undefined;
});
test.describe.configure({ mode: 'serial' });

/** ANSON_SETUP_CODE, else the file in ANSON_SETUP_CODE_FILE, else `docker compose logs anson`. */
function setupCode(): string {
  if (fresh) return fresh.setupCode;
  const direct = process.env.ANSON_SETUP_CODE?.trim();
  if (direct) return direct;
  const file = process.env.ANSON_SETUP_CODE_FILE;
  if (file) return readFileSync(file, 'utf8').trim();
  const logs = execFileSync('docker', ['compose', 'logs', 'anson'], { encoding: 'utf8' });
  // A restarted container prints a new code: the last one is the live one (docker-smoke.sh: tail -1).
  const match = [...logs.matchAll(new RegExp(CODE_PATTERN, 'g'))].at(-1);
  if (!match?.[1]) throw new Error('No setup code: set ANSON_SETUP_CODE or ANSON_SETUP_CODE_FILE.');
  return match[1];
}

async function needsSetup(page: Page): Promise<boolean> {
  const res = await page.request.get('/api/setup/status');
  expect(res.ok()).toBe(true);
  return ((await res.json()) as { needsSetup: boolean }).needsSetup;
}

async function fillAdminForm(page: Page, code: string): Promise<void> {
  await page.getByLabel('Setup code').fill(code);
  await page.getByLabel('Display name').fill(USER.displayName);
  await page.getByLabel('Username', { exact: true }).fill(USER.username);
  await page.getByLabel('Email (optional)').fill(USER.email);
  await page.getByLabel('Password', { exact: true }).fill(USER.password);
}

/** What a healthy provider says to the fixed prompts of Test connection (models-settings.spec.ts). */
const CONNECTION_SCRIPTS: FakeScript[] = [
  {
    name: 'tool-result',
    match: { tool: 'record_number', hasToolResults: true },
    reply: { text: 'Recorded.' },
  },
  {
    name: 'tool-call',
    match: { tool: 'record_number', hasToolResults: false },
    reply: { toolCalls: [{ name: 'record_number', arguments: { n: 42 } }] },
  },
  {
    name: 'schema',
    match: { lastUser: 'Return a JSON object' },
    reply: { json: { title: 'Connection test', count: 3, note: null } },
  },
];

const ANSWER_1 = 'We are building a bakery ordering app for neighbourhood shops.';
const QUESTION_1 = 'Who will use the app every day?';
const ANSWER_2 = 'Shop owners place orders and customers pick them up.';
const DRAFTED = 'I drafted an epic, a story and a working agreement for you to review.';
const EPIC = 'Online ordering for bakeries';
const STORY = 'Customer places a pickup order';
const AGREEMENT = 'Stories need a pickup time before they are ready';

/** The interview as the fake plays it: one question, then (after the answer) three proposals. */
const INTERVIEW_SCRIPTS: FakeScript[] = [
  { name: 'ask', match: { lastUser: 'bakery ordering app' }, reply: { text: QUESTION_1 } },
  {
    name: 'draft-result',
    match: { lastUser: 'Shop owners', hasToolResults: true },
    reply: { text: DRAFTED },
  },
  {
    name: 'draft',
    match: { lastUser: 'Shop owners', hasToolResults: false },
    reply: {
      toolCalls: [
        {
          name: 'create_item',
          arguments: { type: 'epic', title: EPIC, reason: 'The first goal you named' },
        },
        {
          name: 'create_item',
          arguments: { type: 'story', title: STORY, points: 3, reason: 'What customers do first' },
        },
        {
          name: 'remember',
          arguments: {
            kind: 'working_agreement',
            text: AGREEMENT,
            reason: 'You said pickups are time-bound',
          },
        },
      ],
    },
  },
];

// Independent of the serial wizard tests below: a failure here must not hide their results.
test.describe('model skipped', () => {
  test.describe.configure({ mode: 'default' });
  test('skipping the model leaves every Anson feature off with a Connect a model link', async ({
    browser,
  }) => {
    test.skip(smoke, NO_FAKE);
    test.setTimeout(240_000); // starting a server (embedded Postgres, migrations) takes a while
    // A second fresh instance (models are instance-wide, so the main one gets a model in step 2).
    const server = await startE2eServer({
      build: false, // global setup built the app
      seedDemo: false,
      label: 'wizard-off',
      port: undefined,
      fakeLlmPort: undefined, // no model on purpose
      setupCodeFile: undefined,
    });
    const context = await browser.newContext({ baseURL: server.baseUrl });
    try {
      const page = await context.newPage();
      await page.goto('/setup');
      await fillAdminForm(page, server.setupCode);
      await page.getByRole('button', { name: 'Create admin account' }).click();
      await expect(page.getByRole('heading', { name: 'Connect a model' })).toBeVisible();
      await page.getByRole('button', { name: 'Skip for now' }).click();
      await expect(page.getByRole('heading', { name: 'Create the first board' })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Connect a model' })).toBeVisible();

      await page.getByLabel('Board name').fill(SKIP_BOARD.name);
      await page.getByLabel('Board key').fill(SKIP_BOARD.key);
      await page.getByRole('button', { name: 'Create board' }).click();
      // No model: the interview step is not offered, the flow ends after the invite step.
      await expect(page.getByRole('heading', { name: 'Invite people' })).toBeVisible();
      await page.getByRole('button', { name: 'Skip and finish' }).click();
      await expect(page).toHaveURL(new RegExp(`/b/${SKIP_BOARD.key}/board$`));

      // The Anson surface of the board says it is off and links to the model settings.
      await page.goto(`/b/${SKIP_BOARD.key}`);
      await expect(page.getByText(/Anson is off: no model is connected/).first()).toBeVisible();
      await expect(page.getByRole('link', { name: 'Connect a model' }).first()).toBeVisible();
      await expect(page.getByRole('textbox', { name: 'Message Anson' })).toBeDisabled();
      await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
      await axeBothSchemes(page, 'home without a model');
      await shot(page, 'model-skipped-home');
    } finally {
      await context.close();
      await server.stop();
    }
  });
});

test('a wrong setup code shows an error and creates no user', async ({ browser }) => {
  const { context, page } = await newPage(browser);
  try {
    expect(
      await needsSetup(page),
      'this spec needs a fresh instance (needsSetup is false): start a new one',
    ).toBe(true);
    await page.goto('/setup');
    await expect(page.getByRole('heading', { name: 'Set up Anson' })).toBeVisible();
    await axeBothSchemes(page, '/setup');
    await shot(page, 'setup');

    await fillAdminForm(page, 'ZZZZ-ZZZZ');
    await page.getByRole('button', { name: 'Create admin account' }).click();
    await expect(page.getByText('The setup code is not correct.').first()).toBeVisible();
    await expect(page).toHaveURL(/\/setup$/);
    await shot(page, 'setup-wrong-code');
    expect(await needsSetup(page)).toBe(true);
  } finally {
    await context.close();
  }
});

/** A fresh browser context (no cookies, no sessionStorage) for the same instance. */
async function newPage(browser: Browser): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL });
  return { context, page: await context.newPage() };
}

/** Step 2 against the fake: add the provider, run Test connection, map the three tiers, save. */
async function connectModelInWizard(page: Page, providerBaseUrl: string): Promise<void> {
  await scriptFake(CONNECTION_SCRIPTS, true, providerBaseUrl);
  await page.getByRole('button', { name: 'Add a provider' }).click();
  await page.getByRole('button', { name: 'Fill in the Ollama preset' }).click();
  await page.getByLabel('Name', { exact: true }).fill(PROVIDER);
  await page.getByLabel('Base URL').fill(providerBaseUrl);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: PROVIDER, level: 4 })).toBeVisible();

  await page.getByRole('button', { name: `Test connection for ${PROVIDER}` }).click();
  const panel = page.getByRole('region', { name: `Test connection: ${PROVIDER}` });
  await panel.getByLabel('Model to test').fill(FAKE_MODEL);
  await panel.getByRole('button', { name: 'Test connection', exact: true }).click();
  const report = panel.locator('.connection-report');
  await expect(report.getByText(/Plain call:\s+Passed/)).toBeVisible();
  await expect(report.getByText(/Tool call:\s+Passed.*3 of 3 trials passed/)).toBeVisible();
  await expect(report.getByText(/JSON schema:\s+Passed/)).toBeVisible();
  await expect(report.getByText(/Streaming:\s+Passed/)).toBeVisible();
  expect(
    (await fakeRequests(providerBaseUrl)).some((r) => r.toolNames.includes('record_number')),
  ).toBe(true);
  await axeBothSchemes(page, 'wizard model step with test report');
  await shotModel(page, 'test-report');

  // Map the tiers: one model for all three, then save.
  await page.getByLabel('Triage provider').selectOption({ label: PROVIDER });
  await page.getByLabel('Triage model').fill(FAKE_MODEL);
  await page.getByRole('button', { name: 'Use one model for all three tiers' }).click();
  await page.getByRole('button', { name: 'Fill in the Ollama values for all tiers' }).click();
  await page.getByRole('button', { name: 'Save tiers' }).click();
  await expect(page.getByText('A model is connected. Continue to the next step.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeEnabled();
  await shotModel(page, 'connected');
}

test('setup creates the admin and the first board, then the browser is closed', async ({
  browser,
}) => {
  const { context, page } = await newPage(browser);
  try {
    await page.goto('/setup');
    await fillAdminForm(page, setupCode());
    await page.getByRole('button', { name: 'Create admin account' }).click();

    await expect(page.getByRole('heading', { name: 'Connect a model' })).toBeVisible();
    if (fakeUrl !== undefined) {
      await connectModelInWizard(page, fakeUrl);
      await page.getByRole('button', { name: 'Continue', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Create the first board' })).toBeVisible();
      await expect(page.getByText('Step 3 of 5: Create the first board')).toBeVisible();
      await expect(page.getByRole('link', { name: 'Connect a model' })).toHaveCount(0);
    } else {
      // The smoke run cannot reach a fake model: skipping leaves Anson visibly off with a link.
      await page.getByRole('button', { name: 'Skip for now' }).click();
      await expect(page.getByRole('heading', { name: 'Create the first board' })).toBeVisible();
      await expect(page.getByText('Step 3 of 5: Create the first board')).toBeVisible();
      await expect(page.getByRole('link', { name: 'Connect a model' })).toBeVisible();
    }
    await axeBothSchemes(page, 'wizard board step');
    await shot(page, 'board-step');

    await page.getByLabel('Board name').fill(BOARD.name);
    await page.getByLabel('Board key').fill(BOARD.key);
    await page.getByRole('button', { name: 'Add column' }).click();
    await page.getByLabel('Column 5 name').fill(BOARD.extraColumn);
    await page.getByRole('button', { name: 'Create board' }).click();

    await expect(page.getByRole('heading', { name: 'Invite people' })).toBeVisible();
    await expect(page.getByText('Create the first board (done)')).toBeVisible();
    await axeBothSchemes(page, 'wizard invite step');
    await shot(page, 'invite-step');
  } finally {
    // Closing the context drops the cookie and the tab's sessionStorage: the browser is gone.
    await context.close();
  }
});

async function signIn(page: Page): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Username or email').fill(USER.username);
  await page.getByLabel('Password', { exact: true }).fill(USER.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
}

test('returning resumes at the invite step and an invite is accepted', async ({ browser }) => {
  const { context, page } = await newPage(browser);
  const guest = await newPage(browser);
  try {
    // A new browser: sign in, then open /setup. Progress is the server's, so it resumes at step 3.
    await signIn(page);
    // The server saved the progress: the admin and board steps are done.
    const saved = await page.request.get('/api/setup/wizard');
    expect(saved.ok()).toBe(true);
    const progress = (await saved.json()) as { done: string[] };
    expect(progress.done).toEqual(expect.arrayContaining(['admin', 'board']));
    if (fakeUrl !== undefined) expect(progress.done).toContain('model');
    await page.goto('/setup');
    await expect(page.getByRole('heading', { name: 'Invite people' })).toBeVisible();
    await expect(page.getByText('Step 4 of 5: Invite people')).toBeVisible();
    await expect(page.getByText('Create the first board (done)')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Create the first board' })).toHaveCount(0);

    await page.getByRole('button', { name: 'Create invite link' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await axeBothSchemes(page, 'wizard invite link dialog');
    await shot(page, 'invite-link');
    const link = await dialog.getByLabel('Link').inputValue();
    expect(link).toContain('/invite/');
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('button', { name: 'Finish setup' })).toBeVisible();

    // The second browser context accepts the link, picks a username and password, and is signed in.
    const invitePath = new URL(link).pathname;
    await guest.page.goto(invitePath);
    await expect(
      guest.page.getByRole('heading', { name: /Join|Accept|Create/ }).first(),
    ).toBeVisible();
    await axeBothSchemes(guest.page, 'invite accept');
    await shot(guest.page, 'invite-accept');
    await guest.page.getByLabel('Display name').fill(GUEST.displayName);
    await guest.page.getByLabel('Username', { exact: true }).fill(GUEST.username);
    await guest.page.getByLabel('Password', { exact: true }).fill(GUEST.password);
    await guest.page.getByRole('button', { name: 'Create account' }).click();
    await expect(guest.page.getByRole('button', { name: 'Sign out' })).toBeVisible();
    // Home sends a person with one board to it.
    await expect(guest.page).toHaveURL(new RegExp(`/b/${BOARD.key}(/board)?$`));
    // The invited guest is a member of the board: it loads for them too.
    await guest.page.goto(`/b/${BOARD.key}/board`);
    await expect(guest.page.getByRole('heading', { name: 'Board', level: 1 })).toBeVisible();
    await expect(guest.page.getByText(BOARD.name, { exact: true }).first()).toBeVisible();
  } finally {
    await guest.context.close();
    await context.close();
  }
});

/** The text of the interview, in the order the fake plays it. */
async function sendAnswer(page: Page, text: string): Promise<void> {
  await page.getByLabel('Your answer').fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
}

test('step 5 interviews the Owner and lists the proposals for approval', async ({ browser }) => {
  test.skip(fakeUrl === undefined, NO_FAKE);
  const providerBaseUrl = fakeUrl ?? '';
  const { context, page } = await newPage(browser);
  try {
    await signIn(page);
    await page.goto('/setup');
    await expect(page.getByRole('heading', { name: 'Invite people' })).toBeVisible();
    // With a model connected, finishing the invite step leads to "Tell Anson about the project".
    await page.getByRole('button', { name: 'Skip and finish', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Tell Anson about the project' })).toBeVisible();
    await expect(page.getByText('Step 5 of 5: Tell Anson about the project')).toBeVisible();
    await expect(page.getByText('Nothing proposed yet.')).toBeVisible();
    await expect(page.getByText(/Anson has asked 0 of 8 questions \(8 left\)/)).toBeVisible();
    await axeBothSchemes(page, 'wizard interview step');
    await shotInterview(page, 'start');

    await scriptFake(INTERVIEW_SCRIPTS, true, providerBaseUrl);
    const log = page.getByRole('log', { name: 'Conversation with Anson' });
    await sendAnswer(page, ANSWER_1);
    await expect(log.getByText(QUESTION_1)).toBeVisible();
    await expect(page.getByText(/Anson has asked 1 of 8 questions \(7 left\)/)).toBeVisible();
    await expect(page.getByText('Nothing proposed yet.')).toBeVisible();
    await shotInterview(page, 'question');

    await sendAnswer(page, ANSWER_2);
    await expect(log.getByText(DRAFTED)).toBeVisible();
    // Everything drafted is a proposal: listed here, nothing is on the board until accepted.
    const proposals = page.getByRole('list', { name: 'Proposals from this interview' });
    await expect(proposals.getByRole('listitem')).toHaveCount(3);
    await expect(proposals.getByText(EPIC)).toBeVisible();
    await expect(proposals.getByText(STORY)).toBeVisible();
    await expect(proposals.getByText('Remember a working agreement')).toBeVisible();
    await expect(page.getByText('3 proposals wait for you.', { exact: false })).toBeVisible();
    await axeBothSchemes(page, 'wizard interview with proposals');
    await shotInterview(page, 'proposals');
    await page.emulateMedia({ colorScheme: 'dark' });
    await shotInterview(page, 'proposals-dark');
    await page.emulateMedia({ colorScheme: 'light' });

    // The fake saw the planner tier's model and both Owner answers.
    const seen = await fakeRequests(providerBaseUrl);
    expect(seen.some((r) => r.model === FAKE_MODEL && r.lastUser.includes('Shop owners'))).toBe(
      true,
    );
  } finally {
    await context.close();
  }
});

test('setup finishes on the board', async ({ browser }) => {
  const { context, page } = await newPage(browser);
  try {
    await signIn(page);
    await page.goto('/setup');
    // The admin finishes: the flow ends on the board, never on "Setup complete".
    // With a model the page resumes on step 5 (Finish setup); without one, on the invite step.
    if (fakeUrl !== undefined) {
      await expect(
        page.getByRole('heading', { name: 'Tell Anson about the project' }),
      ).toBeVisible();
      await page.getByRole('button', { name: 'Finish setup', exact: true }).click();
    } else {
      await page.getByRole('button', { name: 'Skip and finish', exact: true }).click();
    }
    await expect(page).toHaveURL(new RegExp(`/b/${BOARD.key}/board$`));
    await expect(page.getByRole('heading', { name: 'Board', level: 1 })).toBeVisible();
    await expect(page.getByText(BOARD.name, { exact: true }).first()).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Setup complete' })).toHaveCount(0);
    await axeBothSchemes(page, 'board after setup');
    await shot(page, 'board');

    // The column added in the wizard was saved with the board.
    await page.goto(`/b/${BOARD.key}/settings/board`);
    await expect(page.getByLabel('Column 5 name')).toHaveValue(BOARD.extraColumn);
    expect(await needsSetup(page)).toBe(false);
    if (fakeUrl !== undefined) {
      // The interview's proposals wait in Needs you; the board is untouched until they are accepted.
      await page.goto(`/b/${BOARD.key}`);
      await expect(page.getByRole('heading', { name: 'Needs you (3)', level: 2 })).toBeVisible();
      await expect(page.locator('.proposal-card').filter({ hasText: EPIC })).toBeVisible();
      await page.goto(`/b/${BOARD.key}/backlog`);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await expect(page.getByText(EPIC)).toHaveCount(0);
      await expect(page.getByText(STORY)).toHaveCount(0);
    }
  } finally {
    await context.close();
  }
});

test('settings, sign out and sign in again', async ({ browser }) => {
  const { context, page } = await newPage(browser);
  try {
    await page.goto('/login');
    await page.getByLabel('Username or email').fill(USER.username);
    await page.getByLabel('Password', { exact: true }).fill(USER.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();

    await page.goto('/settings/account');
    await expect(page.getByLabel('Display name')).toHaveValue(USER.displayName);
    await axeBothSchemes(page, '/settings/account');
    await shot(page, 'settings-account');

    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login/);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await axeBothSchemes(page, '/login');
    await shot(page, 'login');

    await page.getByLabel('Username or email').fill(USER.username);
    await page.getByLabel('Password', { exact: true }).fill(USER.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
    await page.goto('/settings/account');
    await expect(page.getByLabel('Display name')).toHaveValue(USER.displayName);
  } finally {
    await context.close();
  }
});
