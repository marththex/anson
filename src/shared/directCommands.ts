/**
 * The ⌘K direct command grammar (REQ-CHAT-04, design 16.4). Pure: no model, no I/O. The caller
 * hands in the board's loaded columns, members, sprints and boards; the answer says exactly what
 * Enter will do (`preview`) and, for a command, which command to send. Anything that is not a
 * command form is free text for Anson (`ask`).
 */
import { POINTS_SCALE } from './commands/common.js';

export interface DirectColumn {
  id: string;
  name: string;
}
export interface DirectMember {
  id: string;
  username: string;
  displayName: string;
}
export interface DirectSprint {
  id: string;
  number: number;
  name: string;
  state: string;
}
export interface DirectBoard {
  key: string;
  name: string;
}

export interface DirectContext {
  /** The board the person is on; none off a board (then board commands are refused). */
  boardKey?: string | undefined;
  columns: readonly DirectColumn[];
  members: readonly DirectMember[];
  /** Active and planned sprints; undefined while they have not loaded. */
  sprints?: readonly DirectSprint[] | undefined;
  boards: readonly DirectBoard[];
  /** The person's role on the board; a viewer cannot run commands that write. */
  role?: string | undefined;
  /** The signed-in person, for `assign ANS-12 to me`. */
  meId?: string | undefined;
}

export type DirectCommand =
  | { name: 'item.move'; itemKey: string; columnId: string; columnName: string }
  | { name: 'item.assign'; itemKey: string; assigneeId: string | null; assigneeName: string | null }
  | { name: 'item.points'; itemKey: string; points: number | null }
  | { name: 'comment.add'; itemKey: string; body: string }
  | { name: 'item.create'; type: 'task'; title: string }
  | { name: 'sprint.start'; sprintId: string; sprintName: string }
  | {
      name: 'sprint.complete';
      sprintId: string;
      sprintName: string;
      carryOver: 'next_sprint' | 'backlog';
    }
  | { name: 'anson.pause' }
  | { name: 'anson.resume' };

export interface DirectChoice {
  label: string;
  /** The full command to put in the box when this choice is picked. */
  input: string;
}

export type ParseResult =
  | { kind: 'command'; command: DirectCommand; preview: string }
  | { kind: 'navigate'; to: string; preview: string }
  | { kind: 'ask'; text: string; preview: string }
  | { kind: 'ambiguous'; preview: string; choices: DirectChoice[] }
  | { kind: 'invalid'; preview: string };

export const MAX_COMMENT = 5000;
export const MAX_TITLE = 200;

const STRICT_KEY = /^([A-Za-z][A-Za-z0-9]{1,5})-([1-9][0-9]*)$/;
const LOOSE_KEY = /^[A-Za-z][A-Za-z0-9]*-\d+$/;

/** A navigation target for "Go to" and `go to`. */
export interface GoToTarget {
  label: string;
  to: string;
  kind: 'page' | 'board';
}

/** Pages (for the board the person is on) and boards. */
export function goToTargets(ctx: DirectContext): GoToTarget[] {
  const targets: GoToTarget[] = [];
  const base = ctx.boardKey === undefined ? undefined : `/b/${encodeURIComponent(ctx.boardKey)}`;
  if (base !== undefined) {
    targets.push(
      { label: 'Home', to: base, kind: 'page' },
      { label: 'Board', to: `${base}/board`, kind: 'page' },
      { label: 'Backlog', to: `${base}/backlog`, kind: 'page' },
      { label: 'Sprints', to: `${base}/backlog`, kind: 'page' },
      { label: 'Retro', to: `${base}/retro`, kind: 'page' },
      { label: 'Settings', to: `${base}/settings`, kind: 'page' },
    );
  } else {
    targets.push({ label: 'Settings', to: '/settings/account', kind: 'page' });
  }
  for (const board of ctx.boards) {
    targets.push({
      label: `${board.key} ${board.name}`,
      to: `/b/${encodeURIComponent(board.key)}`,
      kind: 'board',
    });
  }
  return targets;
}

const norm = (text: string): string => text.trim().replace(/\s+/g, ' ').toLowerCase();

type Match<T> = { kind: 'one'; item: T } | { kind: 'many'; items: T[] } | { kind: 'none' };

/**
 * Case-insensitive name matching: an exact name wins, else a unique prefix. `names` gives the
 * names one thing answers to (a member has a username and a display name).
 */
function matchName<T>(query: string, things: readonly T[], names: (t: T) => string[]): Match<T> {
  const q = norm(query);
  if (q === '') return { kind: 'none' };
  const exact = things.filter((t) => names(t).some((n) => norm(n) === q));
  if (exact.length === 1) return { kind: 'one', item: exact[0] as T };
  if (exact.length > 1) return { kind: 'many', items: exact };
  const prefix = things.filter((t) => names(t).some((n) => norm(n).startsWith(q)));
  if (prefix.length === 1) return { kind: 'one', item: prefix[0] as T };
  if (prefix.length > 1) return { kind: 'many', items: prefix };
  return { kind: 'none' };
}

function unquote(text: string): string {
  const t = text.trim();
  const first = t[0];
  if (t.length >= 2 && (first === '"' || first === "'") && t.endsWith(first)) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function clip(text: string, max = 80): string {
  const chars = [...text];
  return chars.length <= max
    ? text
    : `${chars.slice(0, max).join('')}… (first ${max} of ${chars.length} characters shown)`;
}

const invalid = (preview: string): ParseResult => ({ kind: 'invalid', preview });

function ambiguous(what: string, query: string, choices: DirectChoice[]): ParseResult {
  return {
    kind: 'ambiguous',
    preview: `Nothing will happen yet: “${query}” matches more than one ${what}. Pick one.`,
    choices,
  };
}

interface KeyOk {
  ok: true;
  key: string;
  boardKey: string;
}
interface KeyBad {
  ok: false;
  result: ParseResult | undefined;
}

/**
 * Reads an item key. `undefined` result: the word is not key-like at all (so the line is free
 * text); an `invalid` result: key-like but unusable.
 */
function readKey(word: string, ctx: DirectContext, allowOtherBoard: boolean): KeyOk | KeyBad {
  const strict = STRICT_KEY.exec(word);
  if (!strict) {
    return {
      ok: false,
      result: LOOSE_KEY.test(word)
        ? invalid(`“${word}” is not an item key. Keys look like ANS-12.`)
        : undefined,
    };
  }
  const boardKey = (strict[1] as string).toUpperCase();
  const key = `${boardKey}-${strict[2] as string}`;
  if (ctx.boardKey === boardKey) return { ok: true, key, boardKey };
  const known = ctx.boards.some((b) => b.key === boardKey);
  if (allowOtherBoard && known) return { ok: true, key, boardKey };
  if (ctx.boardKey === undefined && !allowOtherBoard) {
    return { ok: false, result: invalid('Open a board first: this command works on a board.') };
  }
  return {
    ok: false,
    result: invalid(
      known
        ? `${key} is on board ${boardKey}, not ${ctx.boardKey ?? 'this one'}. Open that board first.`
        : `${key} is not an item on this board.`,
    ),
  };
}

function needBoard(ctx: DirectContext): ParseResult | undefined {
  return ctx.boardKey === undefined
    ? invalid('Open a board first: this command works on a board.')
    : undefined;
}

function firstWord(text: string): [string, string] {
  const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return m ? [m[1] as string, (m[2] ?? '').trim()] : ['', ''];
}

function parseMove(rest: string, ctx: DirectContext): ParseResult | undefined {
  const [word, after] = firstWord(rest);
  const key = readKey(word, ctx, false);
  if (!key.ok) return key.result;
  if (after === '')
    return invalid(`Say which column to move ${key.key} to: move ${key.key} to Review.`);
  const afterTo = /^to\s+([\s\S]+)$/i.exec(after);
  const whole = unquote(after);
  const wholeIsColumn = ctx.columns.some((c) => norm(c.name) === norm(whole));
  const attempts = afterTo && !wholeIsColumn ? [unquote(afterTo[1] as string), whole] : [whole];
  let found: Match<DirectColumn> = { kind: 'none' };
  let used = attempts[0] as string;
  for (const attempt of attempts) {
    const m = matchName(attempt, ctx.columns, (c) => [c.name]);
    if (m.kind !== 'none') {
      found = m;
      used = attempt;
      break;
    }
  }
  if (found.kind === 'none') {
    const names = ctx.columns.map((c) => c.name).join(', ');
    return invalid(
      `No column is named or starts with “${used}”.${names === '' ? '' : ` Columns: ${names}.`}`,
    );
  }
  if (found.kind === 'many') {
    return ambiguous(
      'column',
      used,
      found.items.map((c) => ({ label: c.name, input: `move ${key.key} to ${c.name}` })),
    );
  }
  const column = found.item;
  return {
    kind: 'command',
    command: { name: 'item.move', itemKey: key.key, columnId: column.id, columnName: column.name },
    preview: `Move ${key.key} to ${column.name}.`,
  };
}

const NOBODY = new Set(['nobody', 'none', 'no one', 'noone', 'unassigned']);

function parseAssign(rest: string, ctx: DirectContext): ParseResult | undefined {
  const [word, after] = firstWord(rest);
  const key = readKey(word, ctx, false);
  if (!key.ok) return key.result;
  const who = unquote((/^to\s+([\s\S]+)$/i.exec(after)?.[1] ?? after).replace(/^@/, ''));
  if (who === '') return invalid(`Say who to assign ${key.key} to: assign ${key.key} to @name.`);
  if (NOBODY.has(norm(who))) return assignResult(key.key, null);
  if (norm(who) === 'me') {
    const me = ctx.members.find((m) => m.id === ctx.meId);
    if (!me) return invalid('You are not a member who can be assigned items on this board.');
    return assignResult(key.key, me);
  }
  const found = matchName(who, ctx.members, (m) => [m.username, m.displayName]);
  if (found.kind === 'none') {
    return invalid(`No member is named or starts with “${who}”.`);
  }
  if (found.kind === 'many') {
    return ambiguous(
      'member',
      who,
      found.items.map((m) => ({
        label: `${m.displayName} (@${m.username})`,
        input: `assign ${key.key} to @${m.username}`,
      })),
    );
  }
  return assignResult(key.key, found.item);
}

function assignResult(itemKey: string, member: DirectMember | null): ParseResult {
  return {
    kind: 'command',
    command: {
      name: 'item.assign',
      itemKey,
      assigneeId: member?.id ?? null,
      assigneeName: member?.displayName ?? null,
    },
    preview: member ? `Assign ${itemKey} to ${member.displayName}.` : `Unassign ${itemKey}.`,
  };
}

function parseUnassign(rest: string, ctx: DirectContext): ParseResult | undefined {
  const [word, after] = firstWord(rest);
  if (after !== '') return undefined;
  const key = readKey(word, ctx, false);
  if (!key.ok) return key.result;
  return assignResult(key.key, null);
}

function parsePoints(rest: string, ctx: DirectContext): ParseResult | undefined {
  const [word, after] = firstWord(rest);
  const key = readKey(word, ctx, false);
  if (!key.ok) return key.result;
  const scale = POINTS_SCALE.join(', ');
  if (after === '') return invalid(`Say how many points ${key.key} gets. Allowed: ${scale}.`);
  const value = after.toLowerCase();
  if (value === 'none' || value === 'clear') {
    return {
      kind: 'command',
      command: { name: 'item.points', itemKey: key.key, points: null },
      preview: `Clear the points of ${key.key}.`,
    };
  }
  // Linear check, and a length guard so a pasted wall of digits is never scanned (no ReDoS).
  const n =
    value.length <= 6 && /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value) ? Number(value) : Number.NaN;
  if (!(POINTS_SCALE as readonly number[]).includes(n)) {
    return invalid(`“${after}” is not a points value. Allowed: ${scale}, or none.`);
  }
  return {
    kind: 'command',
    command: { name: 'item.points', itemKey: key.key, points: n },
    preview: `Set ${key.key} to ${n} ${n === 1 ? 'point' : 'points'}.`,
  };
}

function parseComment(rest: string, ctx: DirectContext): ParseResult | undefined {
  const [word, body] = firstWord(rest);
  const key = readKey(word, ctx, false);
  if (!key.ok) return key.result;
  if (body === '') return invalid(`Write the comment: comment ${key.key} your text.`);
  if ([...body].length > MAX_COMMENT) {
    return invalid(
      `A comment is at most ${MAX_COMMENT} characters; this one has ${[...body].length}.`,
    );
  }
  return {
    kind: 'command',
    command: { name: 'comment.add', itemKey: key.key, body },
    preview: `Add this comment to ${key.key}: “${clip(body)}”`,
  };
}

function parseCreate(rest: string, ctx: DirectContext): ParseResult | undefined {
  const m = /^task(?:\s+([\s\S]*))?$/i.exec(rest);
  if (!m) return undefined;
  const board = needBoard(ctx);
  if (board) return board;
  const title = (m[1] ?? '').trim();
  if (title === '') return invalid('Give the task a title: create task Fix the login page.');
  if ([...title].length > MAX_TITLE) {
    return invalid(
      `A title is at most ${MAX_TITLE} characters; this one has ${[...title].length}.`,
    );
  }
  return {
    kind: 'command',
    command: { name: 'item.create', type: 'task', title },
    preview: `Create the task “${title}” in the Backlog of ${ctx.boardKey ?? ''}.`,
  };
}

function resolveTarget(text: string, ctx: DirectContext, strict: boolean): ParseResult | undefined {
  const target = unquote(text);
  if (target === '') return strict ? invalid('Say where to go: go to Backlog.') : undefined;
  const asKey = readKey(target, ctx, true);
  if (asKey.ok) {
    return {
      kind: 'navigate',
      to: `/b/${encodeURIComponent(asKey.boardKey)}/items/${asKey.key}`,
      preview: `Open ${asKey.key}.`,
    };
  }
  if (asKey.result) return asKey.result;
  const targets = goToTargets(ctx);
  const found = matchName(target, targets, (t) =>
    t.kind === 'board' ? [t.label, t.label.split(' ')[0] as string] : [t.label],
  );
  if (found.kind === 'one') {
    return {
      kind: 'navigate',
      to: found.item.to,
      preview:
        found.item.kind === 'board'
          ? `Go to board ${found.item.label}.`
          : `Go to ${found.item.label}${found.item.label === 'Sprints' ? ' (the Backlog page)' : ''}.`,
    };
  }
  if (found.kind === 'many') {
    return ambiguous(
      'page or board',
      target,
      found.items.map((t) => ({ label: t.label, input: `go to ${t.label}` })),
    );
  }
  return strict ? invalid(`No page, board or item matches “${target}”.`) : undefined;
}

type CarryChoice = 'next_sprint' | 'backlog' | undefined;

function sprintArg(
  verb: 'start' | 'complete',
  rest: string,
): { ok: true; number: number | undefined; carry: CarryChoice } | { ok: false } {
  const tail = verb === 'complete' ? '(?:\\s+to\\s+(backlog|next(?:\\s+sprint)?))?' : '';
  const m = new RegExp(`^sprint(?:\\s+(\\d+))?${tail}$`, 'i').exec(rest);
  if (!m) return { ok: false };
  const carry =
    m[2] === undefined ? undefined : m[2].toLowerCase() === 'backlog' ? 'backlog' : 'next_sprint';
  return { ok: true, number: m[1] === undefined ? undefined : Number(m[1]), carry };
}

function parseSprint(
  verb: 'start' | 'complete',
  rest: string,
  ctx: DirectContext,
): ParseResult | undefined {
  const arg = sprintArg(verb, rest);
  if (!arg.ok) return undefined;
  const board = needBoard(ctx);
  if (board) return board;
  if (ctx.sprints === undefined)
    return invalid('Sprints have not loaded yet. Try again in a moment.');
  const wanted = verb === 'start' ? 'planned' : 'active';
  const all = ctx.sprints.filter((s) => s.state === wanted).sort((a, b) => a.number - b.number);
  const list = arg.number === undefined ? all : all.filter((s) => s.number === arg.number);
  if (list.length === 0) {
    return invalid(
      verb === 'start'
        ? arg.number === undefined
          ? 'There is no planned sprint to start.'
          : `There is no planned sprint ${arg.number}.`
        : arg.number === undefined
          ? 'There is no active sprint to complete.'
          : `Sprint ${arg.number} is not the active sprint.`,
    );
  }
  if (list.length > 1) {
    return ambiguous(
      'sprint',
      'sprint',
      list.map((s) => ({ label: s.name, input: `${verb} sprint ${s.number}` })),
    );
  }
  const sprint = list[0] as DirectSprint;
  if (verb === 'start') {
    return {
      kind: 'command',
      command: { name: 'sprint.start', sprintId: sprint.id, sprintName: sprint.name },
      preview: `Start ${sprint.name}. Its items are committed.`,
    };
  }
  // REQ-SPR-03: unfinished items default to the next planned sprint, else the Backlog.
  const next = ctx.sprints
    .filter((s) => s.state === 'planned')
    .sort((a, b) => a.number - b.number)[0];
  const carryOver = arg.carry ?? (next ? 'next_sprint' : 'backlog');
  const where =
    carryOver === 'backlog'
      ? 'go back to the Backlog'
      : next
        ? `move to ${next.name}`
        : 'move to a new sprint that is created now';
  return {
    kind: 'command',
    command: { name: 'sprint.complete', sprintId: sprint.id, sprintName: sprint.name, carryOver },
    preview: `Complete ${sprint.name}. Unfinished items ${where}.`,
  };
}

function parseAnson(
  verb: 'pause' | 'resume',
  rest: string,
  ctx: DirectContext,
): ParseResult | undefined {
  if (norm(rest) !== 'anson') return undefined;
  const board = needBoard(ctx);
  if (board) return board;
  return {
    kind: 'command',
    command: { name: verb === 'pause' ? 'anson.pause' : 'anson.resume' },
    preview:
      verb === 'pause'
        ? `Pause Anson on ${ctx.boardKey ?? ''}. It answers nothing and changes nothing until resumed.`
        : `Resume Anson on ${ctx.boardKey ?? ''}.`,
  };
}

/** Parses what was typed in the ⌘K box. Never calls anything; the answer is a plan, not an effect. */
export function parseDirectCommand(input: string, ctx: DirectContext): ParseResult {
  const text = input.trim();
  const ask: ParseResult = {
    kind: 'ask',
    text,
    preview: text === '' ? '' : `Send this to Anson: “${clip(text)}”`,
  };
  if (text === '') return ask;
  const [rawVerb, rest] = firstWord(text);
  const verb = rawVerb.toLowerCase();
  let result: ParseResult | undefined;
  switch (verb) {
    case 'move':
      result = parseMove(rest, ctx);
      break;
    case 'assign':
      result = parseAssign(rest, ctx);
      break;
    case 'unassign':
      result = parseUnassign(rest, ctx);
      break;
    case 'points':
      result = parsePoints(rest, ctx);
      break;
    case 'comment':
      result = parseComment(rest, ctx);
      break;
    case 'create':
      result = parseCreate(rest, ctx);
      break;
    case 'open':
      result = resolveTarget(rest, ctx, false);
      break;
    case 'go': {
      const to = /^to\s+([\s\S]*)$/i.exec(rest);
      result = to ? resolveTarget(to[1] as string, ctx, true) : undefined;
      break;
    }
    case 'goto':
      result = resolveTarget(rest, ctx, true);
      break;
    case 'start':
      result = parseSprint('start', rest, ctx);
      break;
    case 'complete':
      result = parseSprint('complete', rest, ctx);
      break;
    case 'pause':
    case 'resume':
      result = parseAnson(verb, rest, ctx);
      break;
    default:
      result = undefined;
  }
  if (result?.kind === 'command' && ctx.role === 'viewer') {
    return invalid(`You can't do this as a Viewer, so nothing will happen: ${result.preview}`);
  }
  return result ?? ask;
}

/** The "Go to" pages and boards that start with what was typed (every word counts as a start). */
export function filterGoToTargets(targets: readonly GoToTarget[], query: string): GoToTarget[] {
  const q = norm(query);
  if (q === '') return [];
  return targets.filter(
    (t) =>
      norm(t.label)
        .split(' ')
        .some((w) => w.startsWith(q)) || norm(t.label).startsWith(q),
  );
}
