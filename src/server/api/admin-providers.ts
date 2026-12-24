import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { commandError } from '../../shared/errors.js';
import type { FieldError } from '../../shared/errors.js';
import {
  providerCreateSchema,
  providerPatchSchema,
  providerTestSchema,
  tiersPutSchema,
  tiersTestSchema,
} from '../../shared/providers.js';
import type { ProviderService } from '../providers/service.js';
import { noStore } from './auth.js';
import { sendCommandError } from './errors.js';
import { isUuid, paramOf, requireAdmin } from './links.js';

/** Fields whose keys the Admin types (header names, extra_body keys): the path stops at the field. */
const KEYED_FIELDS: ReadonlySet<string> = new Set(['extraHeaders', 'extraBody']);

/** A field path that never carries a record key, because a pasted secret can sit in a key. */
function problemPath(path: readonly PropertyKey[]): string {
  const first = path[0];
  if (typeof first === 'string' && KEYED_FIELDS.has(first)) return first;
  return path.map(String).join('.');
}

/**
 * Field problems of a body that did not parse. Only the fixed sentences of our own checks are
 * passed on; any other issue becomes "Invalid value." (a Zod message can quote the rejected value,
 * and these bodies hold keys and headers).
 */
function bodyProblems(error: z.ZodError): FieldError[] {
  return error.issues.map((issue) => {
    const path = problemPath(issue.path);
    if (issue.code === 'custom') return { path, message: issue.message };
    if (issue.code === 'unrecognized_keys') return { path: '', message: 'Unknown field.' };
    const required = issue.code === 'invalid_type' && issue.message.endsWith('received undefined');
    return {
      path,
      message: required ? 'This field is required.' : 'Invalid value.',
    };
  });
}

function invalid(request: FastifyRequest, reply: FastifyReply, error: z.ZodError): FastifyReply {
  return sendCommandError(
    request,
    reply,
    commandError('validation_failed', 'The request is not valid.', { fields: bodyProblems(error) }),
  );
}

/**
 * An `AbortController` that fires when the client goes away before the answer is sent, so a test
 * that waits on a model stops calling it (design 9.7). `done()` removes the listener.
 */
function abortOnDisconnect(reply: FastifyReply): { signal: AbortSignal; done: () => void } {
  const controller = new AbortController();
  const onClose = (): void => {
    if (!reply.raw.writableFinished) controller.abort();
  };
  reply.raw.once('close', onClose);
  return { signal: controller.signal, done: () => reply.raw.off('close', onClose) };
}

/** `?probe=1` (also `true`); `?probe=only` for the tiers' probe-only action. */
function probeOption(request: FastifyRequest): boolean | 'only' {
  const value = (request.query as Record<string, unknown> | undefined)?.probe;
  if (value === 'only') return 'only';
  return value === '1' || value === 'true';
}

/**
 * The provider and tier admin routes (design 5.2, REQ-PROV-01, 04, 10, REQ-SEC-07#2): Admin only
 * (403 for everyone else, so a provider URL can only be set by an Admin), session and CSRF like
 * every other unsafe route. Keys and headers are write-only: responses carry `secretSet` and
 * `headersSet`, never a value. `no-store` on every response.
 */
export function registerAdminProviderRoutes(
  app: FastifyInstance,
  providers: ProviderService,
): void {
  app.get('/api/admin/providers', async (request, reply) => {
    noStore(reply);
    if (requireAdmin(request, reply, 'Only an admin can list providers.') === undefined) {
      return reply;
    }
    return { providers: await providers.listProviders() };
  });

  app.post('/api/admin/providers', async (request, reply) => {
    noStore(reply);
    const actorId = requireAdmin(request, reply, 'Only an admin can create providers.');
    if (actorId === undefined) return reply;
    const body = providerCreateSchema.safeParse(request.body);
    if (!body.success) return invalid(request, reply, body.error);
    const created = await providers.createProvider(actorId, body.data);
    if (!created.ok) return sendCommandError(request, reply, created.error);
    return reply.status(201).send({ provider: created.value });
  });

  app.patch('/api/admin/providers/:id', async (request, reply) => {
    noStore(reply);
    const actorId = requireAdmin(request, reply, 'Only an admin can change providers.');
    if (actorId === undefined) return reply;
    const id = paramOf(request, 'id');
    if (!isUuid(id)) {
      return sendCommandError(request, reply, commandError('not_found', 'Provider not found.'));
    }
    const body = providerPatchSchema.safeParse(request.body);
    if (!body.success) return invalid(request, reply, body.error);
    const updated = await providers.updateProvider(actorId, id, body.data);
    if (!updated.ok) return sendCommandError(request, reply, updated.error);
    return { provider: updated.value };
  });

  app.post('/api/admin/providers/:id/test', async (request, reply) => {
    noStore(reply);
    const actorId = requireAdmin(request, reply, 'Only an admin can test providers.');
    if (actorId === undefined) return reply;
    const id = paramOf(request, 'id');
    if (!isUuid(id)) {
      return sendCommandError(request, reply, commandError('not_found', 'Provider not found.'));
    }
    const body = providerTestSchema.safeParse(request.body);
    if (!body.success) return invalid(request, reply, body.error);
    const abort = abortOnDisconnect(reply);
    try {
      const tested = await providers.testProvider(actorId, id, body.data, {
        signal: abort.signal,
        probe: probeOption(request) === true,
      });
      if (!tested.ok) return sendCommandError(request, reply, tested.error);
      return tested.value;
    } finally {
      abort.done();
    }
  });

  app.get('/api/admin/tiers', async (request, reply) => {
    noStore(reply);
    if (requireAdmin(request, reply, 'Only an admin can read the model tiers.') === undefined) {
      return reply;
    }
    return providers.getTiers();
  });

  app.put('/api/admin/tiers', async (request, reply) => {
    noStore(reply);
    const actorId = requireAdmin(request, reply, 'Only an admin can change the model tiers.');
    if (actorId === undefined) return reply;
    const body = tiersPutSchema.safeParse(request.body);
    if (!body.success) return invalid(request, reply, body.error);
    const saved = await providers.putTiers(actorId, body.data);
    if (!saved.ok) return sendCommandError(request, reply, saved.error);
    return saved.value;
  });

  app.post('/api/admin/tiers/test', async (request, reply) => {
    noStore(reply);
    const actorId = requireAdmin(request, reply, 'Only an admin can test the model tiers.');
    if (actorId === undefined) return reply;
    const body = tiersTestSchema.safeParse(request.body ?? {});
    if (!body.success) return invalid(request, reply, body.error);
    const abort = abortOnDisconnect(reply);
    try {
      const tested = await providers.testTiers(actorId, {
        signal: abort.signal,
        probe: probeOption(request),
        ...(body.data.routing === undefined ? {} : { routing: body.data.routing }),
      });
      if (!tested.ok) return sendCommandError(request, reply, tested.error);
      return tested.value;
    } finally {
      abort.done();
    }
  });
}
