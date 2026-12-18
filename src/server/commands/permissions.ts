import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Actor, AnyCommandDef, BoardContext, BoardRoleName } from './types.js';

const ROLE_RANK: Record<BoardRoleName, number> = { viewer: 0, member: 1, owner: 2 };

/** True when `role` is `min` or higher (viewer < member < owner). */
export function roleAtLeast(role: BoardRoleName, min: BoardRoleName): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[min];
}

/** The role a caller acts with: an instance Admin acts as Owner on every board (REQ-BRD-03.1),
 * otherwise the membership role, or null for a non-member. */
export function effectiveRole(
  membershipRole: BoardRoleName | null,
  isAdmin: boolean,
): BoardRoleName | null {
  return isAdmin ? 'owner' : membershipRole;
}

function forbidden(message: string): Result<never> {
  return err(commandError('forbidden', message));
}

/**
 * Step 2 of design 4.2, after the board context is loaded (a non-member never gets here: the
 * loader returned `not_found`). Order: archived board, who may call the command at all, the
 * minimum role, then the Anson checks (`ansonAllowed`, pause). Autonomy (design 8.2) and the
 * per-run budget join in Phase 3.
 *
 * `approved` is true on the approved-proposal path: a person is acting, so the pause is skipped.
 */
export function checkPermission(
  def: AnyCommandDef,
  actor: Actor,
  board: BoardContext,
  approved: boolean,
): Result<void> {
  if (board.archived) {
    if (!def.allowsArchivedBoard) {
      return err(commandError('invalid_state', 'This board is archived.'));
    }
    if (!board.isAdmin) return forbidden('Only an administrator can restore a board.');
  }
  if (def.systemMode === 'only' && actor.type !== 'system') {
    return forbidden('This command is for the system only.');
  }
  if (actor.type === 'system') {
    // The approved path (a proposal stored by the system, accepted by a person) runs only
    // commands marked `proposable`; without an approver the system needs `systemMode`.
    if (approved ? !def.proposable : def.systemMode === 'never') {
      return forbidden('The system cannot run this command.');
    }
  }
  if (def.requiresAdmin && !board.isAdmin) {
    return forbidden('Only an administrator can run this command.');
  }
  if (!roleAtLeast(board.role, def.minRole)) {
    return forbidden(`This command needs the ${def.minRole} role.`);
  }
  if (actor.type === 'anson') {
    if (!def.ansonAllowed) return forbidden('Anson cannot run this command.');
    if (board.ansonPaused && !approved) {
      return err(commandError('paused', 'Anson is paused on this board.'));
    }
  }
  return ok(undefined);
}

/** The approver of an accepted proposal needs the stored command's `minRole` (design 4.2). */
export function checkApprover(def: AnyCommandDef, approver: BoardContext): Result<void> {
  if (def.requiresAdmin && !approver.isAdmin) {
    return forbidden('The approver cannot run this command.');
  }
  if (!roleAtLeast(approver.role, def.minRole)) {
    return forbidden(`The approver needs the ${def.minRole} role.`);
  }
  return ok(undefined);
}
