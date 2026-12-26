// Test helper for the Autonomy and Anson memory tabs: an in-memory fake of their routes on the
// settings test kit. The commands are checked against the shared input schemas. Tests only.
import { autonomyPreset } from '../../../shared/autonomy.js';
import type { AutonomyMode } from '../../../shared/autonomy.js';
import {
  autonomySetLevelInput,
  autonomySetModeInput,
  budgetSetInput,
} from '../../../shared/commands/autonomy.js';
import { memoryForgetInput, memoryRememberInput } from '../../../shared/commands/memory.js';
import { suggestionDecideInput } from '../../../shared/commands/suggestions.js';
import { fakeResponse } from '../../api/fakeResponse.js';
import type { AutonomyView } from './autonomyTypes.js';
import { failure } from './settingsTestKit.js';
import type { Kit, Post } from './settingsTestKit.js';

export interface FakeMemory {
  id: string;
  kind: string;
  text: string;
  source: 'human' | 'anson';
  approvedBy: { id: string; displayName: string } | null;
  createdAt: string;
}

export interface FakeSuggestion {
  id: string;
  actionType: string;
  stats: { window: number; approved: number; rate: number };
  status: 'open' | 'accepted' | 'dismissed';
}

export interface AutonomyFake {
  view: AutonomyView;
  memory: FakeMemory[];
  suggestions: FakeSuggestion[];
  /** Requests for the Owner-only reads (tests assert a Member never makes them). */
  reads: string[];
  paused: boolean;
}

export const SUGGESTION_ID = '00000000-0000-4000-8000-0000000000e1';

export function makeFake(extra: Partial<AutonomyFake> = {}): AutonomyFake {
  return {
    view: {
      mode: 'autopilot',
      custom: false,
      paused: false,
      matrix: { ...autonomyPreset('autopilot', { warmupDone: false }) },
      budget: { runTokens: 100000, dayTokens: 2000000 },
      warmup: {
        done: false,
        applies: true,
        acceptedDrafts: 7,
        medianEditRatio: null,
        needed: 20,
        maxMedian: 0.15,
      },
    },
    memory: [],
    suggestions: [],
    reads: [],
    paused: false,
    ...extra,
  };
}

export function memoryEntry(n: number, extra: Partial<FakeMemory> = {}): FakeMemory {
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    kind: 'fact',
    text: `Note number ${n}`,
    source: 'human',
    approvedBy: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    ...extra,
  };
}

const ok = (value: unknown): Response =>
  fakeResponse({ status: 'applied', value, eventIds: [] }, 200);

const invalid = (issues: { path: PropertyKey[]; message: string }[]): Response =>
  failure('validation_failed', 422, 'The command input does not match the schema.', {
    fields: issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message })),
  });

/** Wires the fake into a kit: its reads and its commands. */
export function wireFake(kit: Kit, fake: AutonomyFake): void {
  const role = (): Kit['role'] => kit.role;
  kit.get = (url) => {
    if (url === '/api/boards/ANS/autonomy') {
      fake.reads.push(url);
      if (role() !== 'owner') return failure('forbidden', 403, 'Only an Owner.');
      return fakeResponse({ ...fake.view, paused: fake.paused });
    }
    if (url.startsWith('/api/boards/ANS/suggestions')) {
      fake.reads.push(url);
      if (role() !== 'owner') return failure('forbidden', 403, 'Only an Owner.');
      return fakeResponse({ items: fake.suggestions });
    }
    if (url === '/api/boards/ANS/memory') {
      fake.reads.push(url);
      if (role() === 'viewer') return failure('forbidden', 403, 'Only a Member.');
      return fakeResponse({ items: fake.memory, limit: 50 });
    }
    if (url === '/api/boards/ANS/anson/status') {
      return fakeResponse({
        mode: fake.view.mode,
        paused: fake.paused,
        canPause: role() !== 'viewer',
        budget: { dayTokens: fake.view.budget.dayTokens, usedTokens: 500000, percent: 25 },
      });
    }
    return undefined;
  };
  kit.override = (post: Post) => {
    const input = post.body;
    switch (post.name) {
      case 'autonomy.setMode': {
        const parsed = autonomySetModeInput.safeParse(input);
        if (!parsed.success) return invalid(parsed.error.issues);
        const mode: AutonomyMode = parsed.data.mode;
        fake.view.mode = mode;
        fake.view.custom = false;
        fake.view.matrix = {
          ...autonomyPreset(mode, { warmupDone: fake.view.warmup.done }),
        };
        return ok({});
      }
      case 'autonomy.setLevel': {
        const parsed = autonomySetLevelInput.safeParse(input);
        if (!parsed.success) return invalid(parsed.error.issues);
        fake.view.matrix[parsed.data.actionType] = parsed.data.level;
        fake.view.custom = true;
        return ok({});
      }
      case 'budget.set': {
        const parsed = budgetSetInput.safeParse(input);
        if (!parsed.success) return invalid(parsed.error.issues);
        fake.view.budget = parsed.data;
        return ok({});
      }
      case 'anson.pause':
      case 'anson.resume':
        fake.paused = post.name === 'anson.pause';
        return ok({});
      case 'suggestion.decide': {
        const parsed = suggestionDecideInput.safeParse(input);
        if (!parsed.success) return invalid(parsed.error.issues);
        const found = fake.suggestions.find((s) => s.id === parsed.data.suggestionId);
        if (!found) return failure('not_found', 404, 'No');
        found.status = parsed.data.accept ? 'accepted' : 'dismissed';
        if (parsed.data.accept) {
          fake.view.matrix[found.actionType as keyof AutonomyView['matrix']] = 'auto';
          fake.view.custom = true;
        }
        return ok({});
      }
      case 'memory.remember': {
        const parsed = memoryRememberInput.safeParse(input);
        if (!parsed.success) return invalid(parsed.error.issues);
        if (fake.memory.length >= 50) {
          return failure(
            'invalid_state',
            409,
            "Anson's memory is full (50 notes). Forget one first, then add this one.",
          );
        }
        fake.memory.push(memoryEntry(fake.memory.length + 100, parsed.data));
        return ok({});
      }
      case 'memory.forget': {
        const parsed = memoryForgetInput.safeParse(input);
        if (!parsed.success) return invalid(parsed.error.issues);
        fake.memory = fake.memory.filter((m) => m.id !== parsed.data.memoryId);
        return ok({});
      }
      default:
        return undefined;
    }
  };
}
