import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import { wizardInputSchema } from '../../shared/wizard.js';
import type { WizardState } from '../../shared/wizard.js';
import { writeAudit } from '../audit/audit.js';
import { PUBLIC_ROUTE_CONFIG } from '../auth/hook.js';
import type { AuthService } from '../auth/hook.js';
import { hashPassword, PASSWORD_MAX_LENGTH } from '../auth/password.js';
import { createSession } from '../auth/sessions.js';
import type { NewSession, SessionUser } from '../auth/sessions.js';
import type { SetupCode } from '../auth/setup-code.js';
import { initialWizardState, readWizardState, writeWizardState } from '../auth/wizard-state.js';
import type { Pool } from '../db/pool.js';
import { withTx } from '../db/tx.js';
import { PRE_SESSION_CONFIG } from '../security/csrf.js';
import { routeLimit } from '../security/rate-limit.js';
import { fieldProblems, hasControlCharacter, noStore, startSessionCookies } from './auth.js';
import { sendCommandError } from './errors.js';

/** One advisory-lock key for "creating the first admin"; `hashtext` turns it into the bigint. */
const SETUP_LOCK = 'anson:setup-admin';

const NOT_FOUND = 'Not found.';
// The same words for a missing, malformed and wrong code, so a near miss looks like any other.
const BAD_CODE = 'The setup code is not correct.';

const noControl = (v: string): boolean => !hasControlCharacter(v);

export const adminFields = z.strictObject({
  displayName: z.string().trim().min(1).max(200).refine(noControl),
  // Case-insensitive: typed in any case, stored lower-case.
  username: z
    .string()
    .trim()
    .transform((v) => v.toLowerCase())
    .pipe(z.string().regex(/^[a-z0-9._-]{3,32}$/)),
  email: z
    .string()
    .trim()
    .max(320)
    .refine(noControl)
    .pipe(z.union([z.literal(''), z.email()]))
    .optional(),
  // Length is checked by `hashPassword` (10 to 128); this bound keeps a huge string from being hashed.
  password: z
    .string()
    .max(PASSWORD_MAX_LENGTH * 4)
    .refine((v) => !v.includes(String.fromCharCode(0))),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function humanExists(pool: Pool): Promise<boolean> {
  const { rows } = await pool.query(`SELECT 1 FROM users WHERE kind = 'human' LIMIT 1`);
  return rows.length > 0;
}

function userBody(user: SessionUser): SessionUser {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
  };
}

interface Created {
  user: SessionUser;
  session: NewSession;
  wizard: WizardState;
}

/**
 * First-run routes (design 5.2, 6; REQ-ACC-01, 02, 09): `GET /api/setup/status`,
 * `POST /api/setup/admin` (pre-session: the setup code stands in for a session) and the admin-only
 * wizard progress pair. `setupCode` is the process's one-time code; it is cleared when the admin
 * exists.
 */
export function registerSetupRoutes(
  app: FastifyInstance,
  auth: AuthService,
  setupCode: SetupCode,
): void {
  const { pool, clock } = auth;

  app.get('/api/setup/status', { config: PUBLIC_ROUTE_CONFIG }, async (_request, reply) => {
    noStore(reply);
    return { needsSetup: !(await humanExists(pool)) };
  });

  app.post(
    '/api/setup/admin',
    { config: { ...PRE_SESSION_CONFIG, ...routeLimit('setupAdmin') } },
    async (request, reply) => {
      noStore(reply);
      // Once an admin exists the endpoint does not exist, whatever the code says.
      if (await humanExists(pool)) {
        setupCode.clear();
        return sendCommandError(request, reply, commandError('not_found', NOT_FOUND));
      }
      const raw = isRecord(request.body) ? request.body : {};
      if (!setupCode.matches(raw['code'])) {
        return sendCommandError(request, reply, commandError('forbidden', BAD_CODE));
      }

      const fields: Record<string, unknown> = { ...raw };
      delete fields['code'];
      const body = adminFields.safeParse(fields);
      if (!body.success) {
        return sendCommandError(
          request,
          reply,
          commandError('validation_failed', 'The request is not valid.', {
            fields: fieldProblems(body.error),
          }),
        );
      }
      const { displayName, username, password } = body.data;
      const email =
        body.data.email === undefined || body.data.email === '' ? null : body.data.email;
      // Hashed before the lock is taken: Argon2 is slow and the lock must be short.
      const hashed = await hashPassword(password);
      if (!hashed.ok) return sendCommandError(request, reply, hashed.error);

      const created = await withTx(pool, async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [SETUP_LOCK]);
        // Re-checked under the lock: the loser of two simultaneous requests sees the winner's row.
        const existing = await tx.query(`SELECT 1 FROM users WHERE kind = 'human' LIMIT 1`);
        if (existing.length > 0) return err(commandError('not_found', NOT_FOUND));

        const now = clock.now();
        const inserted = await tx.tryQuery<{ id: string }>(
          `INSERT INTO users (kind, username, email, display_name, password_hash, role,
                              created_at, updated_at)
           VALUES ('human', $1, $2, $3, $4, 'admin', $5, $5)
           RETURNING id::text AS id`,
          [username, email, displayName, hashed.value, now],
        );
        if (!inserted.ok) {
          // The only rows that can clash are Anson's: the reserved username.
          return err(
            inserted.error.code === 'key_taken'
              ? commandError('validation_failed', 'That username or email is not available.', {
                  fields: [{ path: 'username', message: 'Already in use.' }],
                })
              : inserted.error,
          );
        }
        const id = inserted.value[0]?.id;
        if (id === undefined) throw new Error('setup: insert returned no row');

        await writeAudit(tx, 'setup.admin_created', { actorId: id, clock }, { userId: id });
        const wizard = await writeWizardState(tx, initialWizardState(), id, now);
        const session = await createSession(tx, id, clock);
        const user: SessionUser = { id, username, email, displayName, role: 'admin' };
        return ok<Created>({ user, session, wizard });
      });

      if (!created.ok) {
        if (created.error.code === 'not_found') setupCode.clear();
        return sendCommandError(request, reply, created.error);
      }
      // Committed: the code is spent.
      setupCode.clear();
      startSessionCookies(auth, request, reply, created.value.session);
      return reply.status(201).send({
        user: userBody(created.value.user),
        csrfToken: created.value.session.csrfToken,
        wizard: created.value.wizard,
      });
    },
  );

  const isAdmin = (request: FastifyRequest): boolean => request.session?.user.role === 'admin';

  app.get('/api/setup/wizard', async (request, reply) => {
    noStore(reply);
    if (!isAdmin(request)) {
      return sendCommandError(
        request,
        reply,
        commandError('forbidden', 'Only an admin can see the setup progress.'),
      );
    }
    return readWizardState(pool);
  });

  app.put('/api/setup/wizard', async (request, reply) => {
    noStore(reply);
    const session = request.session;
    if (session === null || session.user.role !== 'admin') {
      return sendCommandError(
        request,
        reply,
        commandError('forbidden', 'Only an admin can change the setup progress.'),
      );
    }
    const body = wizardInputSchema.safeParse(request.body);
    if (!body.success) {
      return sendCommandError(
        request,
        reply,
        commandError('validation_failed', 'The request is not valid.', {
          fields: fieldProblems(body.error),
        }),
      );
    }
    const stored = await withTx(pool, async (tx) =>
      ok(await writeWizardState(tx, body.data, session.user.id, clock.now())),
    );
    if (!stored.ok) return sendCommandError(request, reply, stored.error);
    return stored.value;
  });
}
