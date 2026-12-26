import { z } from 'zod';
import { Id, multilineText, trimmedMultilineText, trimmedText } from './common.js';

/** A rejection reason is at most this long (REQ-AUTO-07#1). */
export const PROPOSAL_REJECT_REASON_MAX = 300;
/** A batch decides at most this many proposals (design 4.3). */
export const PROPOSAL_BATCH_MAX = 50;
/** A pending proposal older than this many days is expired by `proposal.expire` (design 8.3). */
export const PROPOSAL_EXPIRY_DAYS = 14;
/** The edits of one accept stay below this many bytes of JSON, so the stored `decision` (which
 * keeps them) stays under its 64 KiB column check. */
export const PROPOSAL_EDITS_MAX_BYTES = 40_000;

const ChangeKey = z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,63}$/);

const Edits = z
  .record(ChangeKey, z.unknown())
  .refine((v) => new TextEncoder().encode(JSON.stringify(v)).length <= PROPOSAL_EDITS_MAX_BYTES, {
    message: `must be at most ${PROPOSAL_EDITS_MAX_BYTES} bytes`,
  });

const Reason = trimmedMultilineText(PROPOSAL_REJECT_REASON_MAX);

/** `fields`: accept only these change keys. `edits`: replacement values for change keys of the
 * proposal. `overwrite`: apply fields that changed since the proposal was made. */
export const proposalAcceptInput = z.strictObject({
  proposalId: Id,
  fields: z.array(ChangeKey).min(1).max(30).optional(),
  edits: Edits.optional(),
  overwrite: z.boolean().optional(),
});
export type ProposalAcceptInput = z.infer<typeof proposalAcceptInput>;

export const proposalRejectInput = z.strictObject({ proposalId: Id, reason: Reason.optional() });
export type ProposalRejectInput = z.infer<typeof proposalRejectInput>;

/** Proposal ids as the batch compares them: a uuid has one canonical, lower-case spelling, so
 * `ABC...` and `abc...` are one proposal (and a repeat). */
const ProposalIds = z
  .array(Id.transform((id) => id.toLowerCase()))
  .min(1)
  .max(PROPOSAL_BATCH_MAX)
  .refine((ids) => new Set(ids).size === ids.length, { message: 'must not repeat an id' });

export const proposalAcceptBatchInput = z.strictObject({ proposalIds: ProposalIds });
export type ProposalAcceptBatchInput = z.infer<typeof proposalAcceptBatchInput>;

export const proposalRejectBatchInput = z.strictObject({
  proposalIds: ProposalIds,
  reason: Reason.optional(),
});
export type ProposalRejectBatchInput = z.infer<typeof proposalRejectBatchInput>;

export const proposalExpireInput = z.strictObject({ proposalId: Id });
export type ProposalExpireInput = z.infer<typeof proposalExpireInput>;

/** `proposal.create` (system only): the stored command's name and raw input, a one-line summary
 * and the reason the system wants it. */
export const proposalCreateInput = z.strictObject({
  commandName: z.string().regex(/^[A-Za-z][A-Za-z0-9_.]{0,63}$/),
  input: z.record(z.string(), z.unknown()),
  summary: trimmedText(1000),
  reason: multilineText(2000),
});
export type ProposalCreateInput = z.infer<typeof proposalCreateInput>;
