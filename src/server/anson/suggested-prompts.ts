/**
 * Suggested prompts (REQ-CHAT-05, design 7.2 "Rules"): up to four buttons above the chat input,
 * picked by rules from the state of the board. A pure function of the rule state and the clock; no
 * model is called and no text of the board (a title, a name, a note) is read or shown, so the
 * prompts are fixed words that cannot carry anything a person wrote.
 */
import { evaluateRules, sprintDayFacts } from './rules/index.js';
import type { FindingKind, RuleState } from './rules/index.js';

export const MAX_SUGGESTED_PROMPTS = 4;

export interface SuggestedPrompt {
  /** Stable key for the button. */
  id: string;
  /** What clicking sends, as typed by the person. */
  text: string;
}

const PROMPT = {
  burndown: { id: 'burndown', text: "How's our burndown?" },
  blocked: { id: 'blocked', text: "What's blocked?" },
  stale: { id: 'stale', text: 'What has gone stale?' },
  estimates: { id: 'estimates', text: 'Which items need estimates?' },
  wip: { id: 'wip', text: 'Where are we over the WIP limit?' },
  sprintEnd: { id: 'sprint_end', text: 'Summarize how this sprint went' },
  midpoint: { id: 'midpoint', text: 'Are we on track to finish the sprint?' },
  draft: { id: 'draft_story', text: 'Draft a story' },
  plan: { id: 'plan_sprint', text: 'Plan the next sprint' },
} as const satisfies Record<string, SuggestedPrompt>;

/**
 * Up to `MAX_SUGGESTED_PROMPTS` prompts, most useful first: what the day of the sprint calls for,
 * then what the rules found (blocked, stale, missing estimates, WIP), then the two prompts that are
 * always useful (plan the next sprint when none is running, draft a story). Always at least one.
 */
export function suggestedPrompts(state: RuleState, now: Date): SuggestedPrompt[] {
  const kinds = new Set<FindingKind>(evaluateRules(state, now).map((f) => f.kind));
  const active = state.sprints.find((s) => s.state === 'active');
  const picked: SuggestedPrompt[] = [];
  const add = (prompt: SuggestedPrompt, when: boolean): void => {
    if (when && !picked.some((p) => p.id === prompt.id)) picked.push(prompt);
  };

  if (active !== undefined) {
    const day = sprintDayFacts(now, state.board, active);
    add(PROMPT.sprintEnd, day.isLastWorkingDay);
    add(PROMPT.midpoint, day.isMidpoint);
    add(PROMPT.burndown, true);
  }
  add(PROMPT.blocked, kinds.has('blocked_item'));
  add(PROMPT.stale, kinds.has('stale_item'));
  add(PROMPT.estimates, kinds.has('missing_estimate'));
  add(PROMPT.wip, kinds.has('wip_breach'));
  add(PROMPT.plan, active === undefined);
  add(PROMPT.draft, true);
  return picked.slice(0, MAX_SUGGESTED_PROMPTS);
}
