import {
  asksToCreateItem,
  decideDraftFallback,
  DRAFT_FALLBACK_INSTRUCTION,
  isClarifyingReply,
  looksLikeStoryText,
} from './draft-fallback.js';

const STORY = `**Title:** Export the sprint report as CSV

**Acceptance criteria**
- A CSV button is on the report
- The file has one row per item
- Numbers match the report`;

const decide = (
  reply: string,
  options: { request?: string; tools?: string[]; fired?: boolean } = {},
) =>
  decideDraftFallback({
    request: options.request ?? 'Draft a story for exporting the sprint report as CSV',
    reply,
    toolsCalled: options.tools ?? [],
    fired: options.fired ?? false,
  });

describe('asksToCreateItem', () => {
  it.each([
    'Draft a story for exporting the sprint report as CSV',
    'Write a user story about CSV export',
    'please CREATE a bug for the login crash',
    'Create tasks from this',
    'ｄｒａｆｔ a ｓｔｏｒｙ',
    'Anson, could you please draft a new user story for login',
    'Can you write 3 tasks for the release?',
    "Let's create a follow-up task",
    'I need you to create an epic for billing',
    'Create tasks from these notes:\nPriya: fix the redirect',
    'Hi Anson,\nplease draft a story for login',
    'Hello!\n\nCreate a story for login',
    'Hey,\nHi!\nwrite a bug for the crash',
    'Could you please write a detailed user story for login',
    'Draft a good story',
    'Create a detailed task for the release',
    'Create a high priority bug',
    'Draft a technical spike',
    'Write an acceptance-tested story',
    'Draft a Jira-style story',
    'Draft two stories for checkout',
    'Please draft one more story',
    'Draft me a story for login',
    'OK, draft a story for it',
    'Yes please, draft the story',
    'Sure. Create the task',
    'Thanks! Now create a bug for that',
    'Thank you. Then write a task for the follow-up',
    'Create ANS-5 children as stories',
  ])('is true for %j', (text) => {
    expect(asksToCreateItem(text)).toBe(true);
  });

  it.each([
    'How is the sprint going?',
    'Which stories are blocked?',
    'Write me a poem',
    'create a sprint',
    'drafting storyboards',
    '',
    'How do I create a task?',
    'What does it mean to write a story?',
    'Can I create a task here?',
    'Write a summary of the open bugs',
    'Summarize this email:\n"Please create a task for the audit"',
    '\n\nSummarize this:\ncreate a task for the audit',
    'Hi Anson,\nHow do I create a task?',
    'Could I write a story here?',
    'Write a summary of bugs',
    'Create a list of tasks I could do',
    'Make a story for login',
    'Add a task for the audit',
    `${'x '.repeat(200)}create a task`,
  ])('is false for %j', (text) => {
    expect(asksToCreateItem(text)).toBe(false);
  });
});

describe('linear time on degenerate input (M1)', () => {
  const N = 200_000;
  const shapes: Record<string, string> = {
    'spaces then x': `${' '.repeat(N)}x`,
    'hashes, spaces, x': `#${' '.repeat(N)}x`,
    'spaces, star, spaces, x': `${' '.repeat(N / 2)}*${' '.repeat(N / 2)}x`,
    'x, closing brackets, x': `x${')'.repeat(N)}x`,
    'x, stars, x': `x${'*'.repeat(N)}x`,
    'trailing stars': `Is it?${'*'.repeat(N)}`,
    'bullets of spaces': `-${' '.repeat(N)}`,
  };
  it.each(Object.keys(shapes))('finishes fast on %s', (name) => {
    const reply = shapes[name] as string;
    const started = performance.now();
    isClarifyingReply(reply);
    looksLikeStoryText(reply);
    decide(reply);
    decide(`Title${reply}`);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('reads a bounded part: the question at the end and the heading at the start of a long reply', () => {
    expect(isClarifyingReply(`${'filler line\n'.repeat(50_000)}Which format?`)).toBe(true);
    expect(looksLikeStoryText(`Title: x\n${'filler line\n'.repeat(50_000)}`)).toBe(true);
  });
});

describe('isClarifyingReply', () => {
  it('is true when the last non-empty line ends with a question mark, trailing space or not', () => {
    expect(isClarifyingReply('Who will use it, and what should it do?')).toBe(true);
    expect(isClarifyingReply('Who will use it?   \n\n  \n')).toBe(true);
    expect(isClarifyingReply('Some context.\nWhich export format do you need?\t')).toBe(true);
  });

  it('ignores Markdown emphasis and quotes after the question mark', () => {
    expect(isClarifyingReply('Intro\n**Which roles can export?**')).toBe(true);
    expect(isClarifyingReply('Intro\n(Is it for admins only?)')).toBe(true);
  });

  it('accepts a full-width question mark', () => {
    expect(isClarifyingReply('どの形式で出力しますか？')).toBe(true);
  });

  it('is true for a bullet list of 3 or 4 questions even when the last line is not a question', () => {
    const bullets = [
      'A few questions:',
      '- Who uses the export?',
      '- Which columns are needed?',
      '- Is there a size limit?',
      '- Should it run in the background?',
      'Thanks.',
    ].join('\n');
    expect(isClarifyingReply(bullets)).toBe(true);
    expect(isClarifyingReply(bullets.replace('- Should it run in the background?\n', ''))).toBe(
      true,
    );
  });

  it('is true for a numbered list of questions (dot and parenthesis)', () => {
    expect(
      isClarifyingReply('1. Who is it for?\n2. What format?\n3. When is it due?\nThanks.'),
    ).toBe(true);
    expect(isClarifyingReply('1) Who is it for?\n2) What format?\nThanks')).toBe(true);
  });

  it('is true when exactly half of the list lines are questions, false when fewer', () => {
    const half = '- Who is it for?\n- Use the blue theme.\n- What format?\n- Ship on Friday.\nok';
    expect(isClarifyingReply(half)).toBe(true);
    const fewer = '- Who is it for?\n- Use the blue theme.\n- Ship on Friday.\nok';
    expect(isClarifyingReply(fewer)).toBe(false);
  });

  it('is false for a plain-text story, an empty reply and a question mark in the middle of a line', () => {
    expect(isClarifyingReply(STORY)).toBe(false);
    expect(isClarifyingReply('')).toBe(false);
    expect(isClarifyingReply('  \n \n')).toBe(false);
    expect(isClarifyingReply('Why? Because users asked.')).toBe(false);
  });

  it('does not count the fence markers of a code block as lines', () => {
    expect(isClarifyingReply('Draft:\n```\n- one\n- two\n- three\n```\nWhat do you think?')).toBe(
      true,
    );
    expect(isClarifyingReply('Is this right?\n```\nconst x = 1;\n```')).toBe(false);
  });
});

describe('looksLikeStoryText', () => {
  it('finds a Title or Acceptance criteria heading in any Markdown form', () => {
    expect(looksLikeStoryText('Title: Export CSV')).toBe(true);
    expect(looksLikeStoryText('## Title\nExport CSV')).toBe(true);
    expect(looksLikeStoryText('**Acceptance criteria**\nIt works.')).toBe(true);
    expect(looksLikeStoryText('Acceptance Criteria:')).toBe(true);
  });

  it('finds three or more bullet or numbered lines', () => {
    expect(looksLikeStoryText('- a\n- b\n- c')).toBe(true);
    expect(looksLikeStoryText('1. a\n2. b\n3. c')).toBe(true);
    expect(looksLikeStoryText('- a\n- b')).toBe(false);
  });

  it('does not take a sentence that starts with the word title for a heading', () => {
    expect(looksLikeStoryText('Title of the page is fine.')).toBe(false);
    expect(looksLikeStoryText('Done. I created ANS-12.')).toBe(false);
  });

  it('counts the lines of a story inside a fenced block', () => {
    expect(looksLikeStoryText('```\nTitle: Export\n```')).toBe(true);
  });
});

describe('decideDraftFallback', () => {
  it('re-prompts for a plain-text story after a request to draft one', () => {
    expect(decide(STORY)).toBe('reprompt');
    expect(decide(STORY, { request: 'Write a user story about CSV export' })).toBe('reprompt');
  });

  it('re-prompts for three plain bullet lines with trailing whitespace and CRLF', () => {
    expect(decide('Here:\r\n- a  \r\n- b \r\n- c\t\r\n')).toBe('reprompt');
  });

  it('never overrides a reply whose last non-empty line ends with a question mark', () => {
    expect(decide(`${STORY}\n\nShall I create it?\n\n`)).toBe('none');
  });

  it('never overrides a bullet list of 3 or 4 questions (REQ-DRAFT-01#4)', () => {
    const three = '- Who uses it?\n- Which format?\n- When is it due?';
    const four = `${three}\n- Is there a size limit?\nTell me and I will draft it.`;
    expect(decide(three, { request: 'Draft a story for login' })).toBe('none');
    expect(decide(four, { request: 'Draft a story for login' })).toBe('none');
    expect(
      decide('1. Who?\n2. Which format?\n3. When?\nThanks', { request: 'Draft a story' }),
    ).toBe('none');
  });

  it('never overrides a mixed list where at least half the lines are questions', () => {
    expect(decide('- Who uses it?\n- Assume admins.\n- Which format?\n- Assume CSV.\nok')).toBe(
      'none',
    );
  });

  it('does nothing when the run already called create_item or draft_story_text', () => {
    expect(decide(STORY, { tools: ['create_item'] })).toBe('none');
    expect(decide(STORY, { tools: ['get_item', 'draft_story_text'] })).toBe('none');
    expect(decide(STORY, { tools: ['get_item'] })).toBe('reprompt');
  });

  it('does not re-prompt a how-to question, a summary or pasted text that mentions the words (M2)', () => {
    const steps = '1. Click Add\n2. Fill in the title\n3. Save';
    expect(decide(steps, { request: 'How do I create a task?' })).toBe('none');
    expect(decide(steps, { request: 'Write a summary of the open bugs' })).toBe('none');
    expect(
      decide(steps, { request: 'Summarize this email:\n"Please create a task for the audit"' }),
    ).toBe('none');
  });

  it('does nothing when the user did not ask to create or draft an item', () => {
    expect(decide(STORY, { request: 'Show me the acceptance criteria of ANS-1' })).toBe('none');
  });

  it('does nothing for a reply that is not a story', () => {
    expect(decide('Created ANS-14 and ANS-15.')).toBe('none');
    expect(decide('')).toBe('none');
  });

  it('runs once: after the re-prompt a story with no call gets a notice, a question gets none', () => {
    expect(decide(STORY, { fired: true })).toBe('notice');
    expect(decide('Which format should the file have?', { fired: true })).toBe('none');
    expect(decide(STORY, { fired: true, tools: ['create_item'] })).toBe('none');
  });

  it('carries the instruction of the design', () => {
    expect(DRAFT_FALLBACK_INSTRUCTION).toBe('Create it with the tools instead of describing it.');
  });
});
