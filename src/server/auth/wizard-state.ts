import { normalizeWizardState } from '../../shared/wizard.js';
import type { WizardState, WizardInput } from '../../shared/wizard.js';
import type { Pool } from '../db/pool.js';
import type { Tx } from '../db/tx.js';

/** The `instance_settings` key that holds the wizard progress. */
export const WIZARD_KEY = 'setup_wizard';

/** What a fresh instance has after step 1: the admin step done, the next one open. */
export function initialWizardState(): WizardState {
  return normalizeWizardState(['admin'], []);
}

interface SettingRow {
  value: unknown;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

/**
 * Reads the stored progress. Whatever is stored is re-normalised (known steps only, wizard order,
 * `step` derived), so a hand-edited or older row cannot send the UI to a step that does not exist.
 */
export async function readWizardState(pool: Pool): Promise<WizardState> {
  const { rows } = await pool.query<SettingRow>(
    'SELECT value FROM instance_settings WHERE key = $1',
    [WIZARD_KEY],
  );
  const value = rows[0]?.value;
  if (typeof value !== 'object' || value === null) return initialWizardState();
  const record = value as Record<string, unknown>;
  const done = isStringArray(record['done']) ? record['done'] : [];
  const skipped = isStringArray(record['skipped']) ? record['skipped'] : [];
  return normalizeWizardState(
    ['admin', ...done],
    skipped.filter((s) => !done.includes(s)),
  );
}

/** Stores progress (insert or replace) in the caller's transaction and returns what was stored. */
export async function writeWizardState(
  tx: Tx,
  input: Pick<WizardInput, 'done' | 'skipped'>,
  userId: string,
  now: Date,
): Promise<WizardState> {
  const state = normalizeWizardState(input.done, input.skipped);
  await tx.query(
    `INSERT INTO instance_settings (key, value, created_at, updated_at, updated_by)
     VALUES ($1, $2::jsonb, $3, $3, $4)
     ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by`,
    [WIZARD_KEY, JSON.stringify(state), now, userId],
  );
  return state;
}
