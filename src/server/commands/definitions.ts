import type { AnyCommandDef } from './types.js';

/**
 * Every command of the production registry. Each command module exports its definitions built
 * with `defineCommand`; add them here (P2-06 and later). The pipeline test builds its own registry
 * from test-only definitions, so nothing fake ever lands in this list.
 */
export const COMMAND_DEFINITIONS: readonly AnyCommandDef[] = [];
