// The board data tables, derived from the migrations (REQ-CMD-01#3). A table is board data unless
// it is listed as an instance table here, so a new table is guarded the moment a migration adds
// it, and whoever adds it must decide which kind it is.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** Instance-level tables: accounts, sessions, invites, reset links, settings, model providers and
 * tiers, and the audit log. They hold no board data; their writers are the auth services and `audit/audit.ts`. */
export const INSTANCE_TABLES: readonly string[] = [
  'users',
  'sessions',
  'invites',
  'password_resets',
  'instance_settings',
  'model_providers',
  'model_tiers',
  'audit_log',
];

/** Every table the migrations create, in file order. */
export function migrationTables(dir = path.join(process.cwd(), 'migrations')): string[] {
  const tables: string[] = [];
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    const sql = readFileSync(path.join(dir, file), 'utf8');
    for (const m of sql.matchAll(
      /create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?"?([a-z_][a-z0-9_]*)"?/gi,
    )) {
      tables.push((m[1] as string).toLowerCase());
    }
  }
  return tables;
}

/** Board data tables: boards, board_state, board_members, columns, sprints, items, events, ... */
export function boardDataTables(): string[] {
  return migrationTables().filter((t) => !INSTANCE_TABLES.includes(t));
}
