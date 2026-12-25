/**
 * The four sub-task tools of Anson (design 7.2, 7.4; REQ-DRAFT-02, REQ-DRAFT-04, REQ-TOOL-03,
 * REQ-TOOL-06): `draft_story_text` and `write_summary` run the writer tier, `extract_tasks` the
 * triage tier, and `check_story_style` is a read that has no guide to check against yet.
 *
 * - **Isolated.** Each model call gets a fixed system prompt and the facts passed to the tool, and
 *   nothing else: no tool list, no board dump, no thread (`tasks/writer.ts`, which runs it as a
 *   child run of the loop, so the retry, the tier-up, `model_calls`, the budgets and the cancel are
 *   the loop's own). A brief, pasted notes and the title of a parent item go in as `<untrusted>`
 *   blocks; the facts of a summary go in as one such block of JSON.
 * - **Validated.** The model's reply is checked with the Zod schemas of `shared/anson/schemas.ts`.
 * - **Untrusted going back.** What the writer wrote came from untrusted text, so the result reaches
 *   the main model as `UserText` (wrapped in `<untrusted>` with its source), like any text of a person.
 * - **Scoped.** `parentKey` and `keys` are looked up with `board_id = ctx.boardId`, after the same
 *   reader check as the read tools (`reading`); another board's key is `not_found`.
 *
 * Nothing here logs a prompt, a brief or a reply.
 */
import { ExtractedTasks, StoryDraft, SummaryText } from '../../../shared/anson/schemas.js';
import { findItemId, findLiveItemBrief } from '../../domain/queries.js';
import { untrusted } from '../untrusted.js';
import { SUBTASK_DATA_RULE, runSubtask } from '../tasks/writer.js';
import type { SubtaskDeps, SubtaskFailure } from '../tasks/writer.js';
import type { ToolOutcome } from '../run-types.js';
import type { ToolHandlers } from './index.js';
import { systemText, userText } from './exec.js';
import { reading } from './read.js';
import { fail } from './write-common.js';

const DRAFT_SYSTEM = `You are the writer of a scrum team's board. Draft one user story from the brief.
Return a JSON object with: title (at most 200 characters, short and concrete), description (what and why, in plain sentences), criteria (3 to 8 testable acceptance criteria, one sentence each), points (a story point estimate from 0, 0.5, 1, 2, 3, 5, 8, 13, 21, 40) and labels (0 to 10 short labels).
${SUBTASK_DATA_RULE}`;

const EXTRACT_SYSTEM = `You pull the tasks out of pasted notes or a transcript for a scrum team's board.
Return a JSON object {"tasks": [...]}. Each task has a title (an action, at most 200 characters) and may have notes, assigneeHint (a name or role the text mentions, never a guess) and dueHint (a date or phrase the text mentions, as written). Leave a field out when the text does not say. Do not invent tasks; an empty list is a valid answer.
${SUBTASK_DATA_RULE}`;

const SUMMARY_SYSTEM = `You write a short Markdown summary for a scrum team from the facts you are given, and only from them.
Return a JSON object {"markdown": "..."}. Copy every number from the facts exactly as given; never compute, round, estimate or add one. If the facts do not say something, leave it out.
${SUBTASK_DATA_RULE}`;

const SUMMARY_KINDS = {
  standup:
    'a standup summary: what moved, what is in progress, what is blocked, what needs attention',
  risk: 'a sprint risk summary: what is at risk and why, most serious first',
  retro: 'a retro summary: themes, what went well, what to change',
  sprint_review: 'a sprint review summary: what was completed, what was not, and the numbers given',
} as const;

/** The code of a failed sub-task is for the model; the text is the engine's own fixed message. */
function failed(failure: SubtaskFailure): ToolOutcome {
  return fail(failure.code, failure.message);
}

/** The handlers of the three tools that call a model; they need the loop's model client and tiers. */
export function createSubtaskHandlers(deps: SubtaskDeps): ToolHandlers {
  return {
    draft_story_text: reading<'draft_story_text'>(async (args, { db, board }, ctx) => {
      const parts: string[] = [`Brief:\n${untrusted('brief', args.brief)}`];
      if (args.parentKey !== undefined) {
        const parent = await findLiveItemBrief(db, board.id, args.parentKey);
        if (parent === undefined)
          return fail('not_found', `No item ${args.parentKey} on this board.`);
        parts.push(
          `Parent (${parent.type}) ${args.parentKey}:\n${untrusted(`item:${args.parentKey}:title`, parent.title)}`,
        );
      }
      const made = await runSubtask(ctx, deps, {
        name: 'draft_story_text',
        tier: 'writer',
        system: DRAFT_SYSTEM,
        input: parts.join('\n\n'),
        schema: { name: 'StoryDraft', schema: StoryDraft },
      });
      if (!made.ok) return failed(made.error);
      const draft = made.value;
      return {
        value: {
          draft: {
            title: userText('subtask:draft_story_text:title', draft.title),
            description: userText('subtask:draft_story_text:description', draft.description),
            criteria: draft.criteria.map((c) => userText('subtask:draft_story_text:criterion', c)),
            points: draft.points,
            labels: draft.labels.map((l) => userText('subtask:draft_story_text:label', l)),
          },
          ...(args.parentKey === undefined ? {} : { parentKey: args.parentKey }),
        },
        summary: 'drafted',
      };
    }),

    extract_tasks: reading<'extract_tasks'>(async (args, _reader, ctx) => {
      const made = await runSubtask(ctx, deps, {
        name: 'extract_tasks',
        tier: 'triage',
        system: EXTRACT_SYSTEM,
        input: `Text:\n${untrusted('pasted_text', args.text)}`,
        schema: { name: 'ExtractedTasks', schema: ExtractedTasks },
      });
      if (!made.ok) return failed(made.error);
      const source = 'subtask:extract_tasks';
      return {
        value: {
          tasks: made.value.tasks.map((t) => ({
            title: userText(`${source}:title`, t.title),
            ...(t.notes === undefined ? {} : { notes: userText(`${source}:notes`, t.notes) }),
            ...(t.assigneeHint === undefined
              ? {}
              : { assigneeHint: userText(`${source}:assignee`, t.assigneeHint) }),
            ...(t.dueHint === undefined ? {} : { dueHint: userText(`${source}:due`, t.dueHint) }),
          })),
        },
        summary: `${made.value.tasks.length} tasks`,
      };
    }),

    write_summary: reading<'write_summary'>(async (args, _reader, ctx) => {
      const input = `Write ${SUMMARY_KINDS[args.kind]}.\n\nFacts (JSON from tools):\n${untrusted(
        `facts:${args.kind}`,
        JSON.stringify(args.facts),
      )}`;
      const made = await runSubtask(ctx, deps, {
        name: 'write_summary',
        tier: 'writer',
        system: SUMMARY_SYSTEM,
        input,
        schema: { name: 'SummaryText', schema: SummaryText },
      });
      if (!made.ok) return failed(made.error);
      return {
        value: {
          kind: args.kind,
          markdown: userText(`subtask:write_summary:${args.kind}`, made.value.markdown),
        },
        summary: 'written',
      };
    }),
  };
}

/**
 * `check_story_style` needs no model yet: until a style guide exists (Phase 6) there is nothing to
 * check against, so it answers an empty list. It still checks the reader and that every key is an
 * item of this board, so a wrong or foreign key is `not_found` as it is for the read tools.
 */
export const STYLE_HANDLERS: ToolHandlers = {
  check_story_style: reading<'check_story_style'>(async (args, { db, board }) => {
    const keys = [...new Set(args.keys)];
    for (const key of keys) {
      if ((await findItemId(db, board.id, key)) === undefined) {
        return fail('not_found', `No item ${key} on this board.`);
      }
    }
    return {
      value: {
        findings: [],
        checked: keys.length,
        note: systemText('No style guide is active yet, so there is nothing to check against.'),
      },
      summary: 'no_guide',
    };
  }),
};
