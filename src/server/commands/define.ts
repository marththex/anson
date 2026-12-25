import { ok } from '../../shared/result.js';
import { plainPreview } from './field-diff.js';
import type {
  AnyCommandDef,
  BoardCommandDef,
  NewBoardCommandDef,
  NewBoardRunContext,
  RunContext,
} from './types.js';

/**
 * Builds a registry entry for a command on an existing board. The generics tie `input`, `load`,
 * `versionOf` and `run` together at the definition site; the stored entry is type-erased because
 * the pipeline passes each function the values the same definition produced (parsed input, then
 * the state its own `load` returned).
 */
export function defineCommand<I, O, S = undefined>(def: BoardCommandDef<I, O, S>): AnyCommandDef {
  return {
    name: def.name,
    scope: 'board',
    input: def.input,
    minRole: def.minRole,
    ansonAllowed: def.ansonAllowed ?? false,
    proposable: def.proposable ?? false,
    systemMode: def.systemMode ?? 'never',
    requiresAdmin: def.requiresAdmin ?? false,
    allowsArchivedBoard: def.allowsArchivedBoard ?? false,
    actionTypes: (input, state) => def.actionTypes?.(input as I, state as S) ?? [],
    declaresActionTypes: def.actionTypes !== undefined,
    approvalTarget: (input, state) => def.approvalTarget?.(input as I, state as S) ?? null,
    preview: (input, state) => def.preview?.(input as I, state as S) ?? plainPreview(input),
    declaresPreview: def.preview !== undefined,
    proposalTarget: (input, state) => def.proposalTarget?.(input as I, state as S) ?? null,
    changeKeys: def.changeKeys ?? null,
    overwriteSkipsVersion: def.overwriteSkipsVersion ?? false,
    load: (tx, ctx, input) =>
      def.load === undefined ? Promise.resolve(ok(undefined)) : def.load(tx, ctx, input as I),
    lockUserIds: (input) => def.lockUserIds?.(input as I) ?? [],
    lockUserIdsFrom: (tx, boardId, input, registry) =>
      def.lockUserIdsFrom?.(tx, boardId, input as I, registry) ?? Promise.resolve([]),
    constraintErrors: def.constraintErrors ?? {},
    versioned: def.versionOf !== null,
    versionOf: (input, state) => def.versionOf?.(input as I, state as S) ?? null,
    run: (tx, ctx, input, state) => def.run(tx, ctx as RunContext, input as I, state as S),
  };
}

/** Builds a registry entry for a command that creates a board (design 4.2, `board.create`). */
export function defineNewBoardCommand<I, O>(def: NewBoardCommandDef<I, O>): AnyCommandDef {
  return {
    name: def.name,
    scope: 'new_board',
    input: def.input,
    minRole: 'viewer',
    ansonAllowed: def.ansonAllowed ?? false,
    proposable: def.proposable ?? false,
    systemMode: def.systemMode ?? 'never',
    requiresAdmin: false,
    allowsArchivedBoard: false,
    actionTypes: (input) => def.actionTypes?.(input as I, undefined) ?? [],
    declaresActionTypes: def.actionTypes !== undefined,
    approvalTarget: () => null,
    preview: (input) => plainPreview(input),
    declaresPreview: false,
    proposalTarget: () => null,
    changeKeys: null,
    overwriteSkipsVersion: false,
    load: () => Promise.resolve(ok(undefined)),
    lockUserIds: (input) => def.lockUserIds?.(input as I) ?? [],
    lockUserIdsFrom: () => Promise.resolve([]),
    constraintErrors: def.constraintErrors ?? {},
    versioned: false,
    versionOf: () => null,
    run: (tx, ctx, input) => def.run(tx, ctx as NewBoardRunContext, input as I),
  };
}
