import { COMMAND_DEFINITIONS } from './definitions.js';
import type { AnyCommandDef } from './types.js';

const NAME_PATTERN = /^[a-z][A-Za-z]*(\.[a-z][A-Za-z]*)+$/;

/** Validates the combinations the pipeline relies on. A bad definition is a bug: it throws. */
function assertValid(def: AnyCommandDef): void {
  if (!NAME_PATTERN.test(def.name)) {
    throw new Error(`Command name "${def.name}" must look like "area.verb"`);
  }
  if (def.allowsArchivedBoard && !def.requiresAdmin) {
    throw new Error(`${def.name}: allowsArchivedBoard requires requiresAdmin (design 4.2)`);
  }
  if (def.ansonAllowed && def.systemMode === 'only') {
    throw new Error(`${def.name}: a system-only command cannot be ansonAllowed`);
  }
  if (def.scope === 'new_board' && (def.ansonAllowed || def.systemMode !== 'never')) {
    throw new Error(`${def.name}: a command that creates a board is for signed-in users only`);
  }
  if (def.ansonAllowed && !def.declaresActionTypes) {
    throw new Error(
      `${def.name}: an ansonAllowed command must declare its actionTypes (design 8.2)`,
    );
  }
}

/** Maps command names to definitions (design 4.1). */
export class CommandRegistry {
  private readonly defs = new Map<string, AnyCommandDef>();

  register(def: AnyCommandDef): void {
    assertValid(def);
    if (this.defs.has(def.name)) throw new Error(`Command ${def.name} is already registered`);
    this.defs.set(def.name, def);
  }

  get(name: string): AnyCommandDef | undefined {
    return this.defs.get(name);
  }

  list(): readonly AnyCommandDef[] {
    return [...this.defs.values()];
  }

  /** Names of the commands Anson may call (`ansonAllowed: true`), sorted. */
  ansonAllowedNames(): string[] {
    return this.list()
      .filter((d) => d.ansonAllowed)
      .map((d) => d.name)
      .sort();
  }
}

export function createRegistry(defs: readonly AnyCommandDef[] = []): CommandRegistry {
  const registry = new CommandRegistry();
  for (const def of defs) registry.register(def);
  return registry;
}

/** The production registry. Tests build their own with `createRegistry`. */
export const commandRegistry: CommandRegistry = createRegistry(COMMAND_DEFINITIONS);
