import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { commandError } from '../../shared/errors.js';
import type { AuthService } from '../auth/hook.js';
import { listUsers, updateUser } from '../auth/users.js';
import type { AdminUser } from '../auth/users.js';
import { clearSessionCookies } from '../security/cookies.js';
import { fieldProblems, noStore } from './auth.js';
import { sendCommandError } from './errors.js';
import { isUuid, paramOf, requireAdmin } from './links.js';
import { adminFields } from './setup.js';

// Strict on purpose: username, email and password are not changed by an admin, and any other key
// is refused (422) instead of being ignored.
const patchBody = z
  .strictObject({
    role: z.enum(['admin', 'user']).optional(),
    displayName: adminFields.shape.displayName.optional(),
    isActive: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'no change');

/** The user as the admin endpoints show it. */
function userBody(user: AdminUser): Record<string, unknown> {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
    isActive: user.isActive,
    createdAt: user.createdAt.toISOString(),
    lastSeenAt: user.lastSeenAt === null ? null : user.lastSeenAt.toISOString(),
  };
}

/**
 * `GET /api/admin/users` and `PATCH /api/admin/users/:id` (design 5.2, REQ-ACC-07): admin only,
 * session and CSRF like every other route. Users are deactivated, never deleted.
 */
export function registerAdminUserRoutes(app: FastifyInstance, auth: AuthService): void {
  const { pool, clock } = auth;

  app.get('/api/admin/users', async (request, reply) => {
    noStore(reply);
    if (requireAdmin(request, reply, 'Only an admin can list users.') === undefined) return reply;
    const users = await listUsers(pool);
    return { users: users.map(userBody) };
  });

  app.patch('/api/admin/users/:id', async (request, reply) => {
    noStore(reply);
    const actorId = requireAdmin(request, reply, 'Only an admin can change users.');
    if (actorId === undefined) return reply;
    const id = paramOf(request, 'id');
    if (!isUuid(id)) {
      return sendCommandError(request, reply, commandError('not_found', 'User not found.'));
    }
    const body = patchBody.safeParse(request.body);
    if (!body.success) {
      return sendCommandError(
        request,
        reply,
        commandError('validation_failed', 'The request is not valid.', {
          fields: fieldProblems(body.error),
        }),
      );
    }
    const changes = {
      ...(body.data.role === undefined ? {} : { role: body.data.role }),
      ...(body.data.displayName === undefined ? {} : { displayName: body.data.displayName }),
      ...(body.data.isActive === undefined ? {} : { isActive: body.data.isActive }),
    };
    const updated = await updateUser(pool, id, actorId, changes, clock);
    if (!updated.ok) return sendCommandError(request, reply, updated.error);
    // An admin who deactivated themselves has no session left: drop the cookie too.
    if (id === actorId && updated.value.sessionsRevoked > 0) {
      void reply.header('set-cookie', clearSessionCookies());
    }
    return { user: userBody(updated.value.user) };
  });
}
