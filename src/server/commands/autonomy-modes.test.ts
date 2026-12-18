import { AUTONOMY_ACTION_TYPES, AUTONOMY_MODES } from '../../shared/autonomy.js';
import { AUDIT_DEFINITIONS } from '../audit/audit.js';
import { boardCreateInput } from '../../shared/commands/boards.js';

describe('autonomy modes', () => {
  it('lists the two modes of design 8.1', () => {
    expect([...AUTONOMY_MODES]).toEqual(['autopilot', 'supervised']);
    expect(AUTONOMY_ACTION_TYPES).toContain('draft_story');
  });

  it('is the one source for the audit schema and the board command schema', () => {
    const audit = AUDIT_DEFINITIONS['autonomy.mode_set'].details;
    const id = '3f2a9c1e-7b4d-4e8a-9c55-1d6e0a7b2c10';
    for (const mode of AUTONOMY_MODES) {
      expect(audit.safeParse({ boardId: id, from: mode, to: mode }).success).toBe(true);
    }
    expect(audit.safeParse({ boardId: id, from: 'auto', to: 'supervised' }).success).toBe(false);
    expect(boardCreateInput.shape.autonomyMode.options).toEqual([...AUTONOMY_MODES]);
  });
});
