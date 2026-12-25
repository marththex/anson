/**
 * The approval a person gives a proposal (design 4.2, "Approved-proposal path"): `{approvedBy,
 * proposalId}`. It lets a stored command run without the autonomy check, the pause, the budget and
 * the write limits, so it must never be made by anything but `proposal.accept`, and only after that
 * command has locked the proposal row and seen it pending on this board in the same transaction.
 *
 * The type is branded and every real value is registered in a module-private set, so a cast object
 * literal (`{...} as OnBehalfOf`) is not one: `isOnBehalfOf` is false for it and the pipeline and
 * `applyParsed` refuse it. `mintOnBehalfOf` is imported only by `proposals.ts`: ESLint
 * (`no-restricted-imports`) and `proposals.test.ts` (a scan of the sources) both enforce it.
 */

declare const onBehalfOfBrand: unique symbol;

export interface OnBehalfOf {
  readonly approvedBy: string;
  readonly proposalId: string;
  readonly [onBehalfOfBrand]: true;
}

/** Every value `mintOnBehalfOf` made. A cast or a spread copy is not in it. */
const made = new WeakSet<object>();

/** The only constructor. Import it from `proposals.ts` only. */
export function mintOnBehalfOf(approvedBy: string, proposalId: string): OnBehalfOf {
  const value = Object.freeze({ approvedBy, proposalId }) as OnBehalfOf;
  made.add(value);
  return value;
}

/** True only for a value `mintOnBehalfOf` made (checked at run time, so a cast does not pass). */
export function isOnBehalfOf(value: unknown): value is OnBehalfOf {
  return typeof value === 'object' && value !== null && made.has(value);
}
