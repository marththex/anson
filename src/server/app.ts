import { randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { Writable } from 'node:stream';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyReply, FastifyRequest, RouteOptions } from 'fastify';
import { commandError } from '../shared/errors.js';
import { errorBody, handleError } from './api/errors.js';
import { registerAuthRoutes } from './api/auth.js';
import { registerHealthRoute } from './api/health.js';
import { registerAccountRoutes } from './api/account.js';
import { registerAdminProviderRoutes } from './api/admin-providers.js';
import { registerAdminUserRoutes } from './api/admin-users.js';
import { registerBoardInviteRoutes } from './api/board-invites.js';
import { registerBoardRoutes } from './api/boards.js';
import { registerCommandRoute } from './api/commands.js';
import { registerAnsonChatRoutes } from './api/anson-chat.js';
import { registerAnsonStatusRoute } from './api/anson-status.js';
import { registerAnsonWizardRoutes } from './api/anson-wizard.js';
import { registerActivityRoutes } from './api/activity.js';
import { registerEventRoutes } from './api/events.js';
import { registerItemRoutes } from './api/items.js';
import { registerMemoryRoutes } from './api/memory.js';
import { registerProposalRoutes } from './api/proposals.js';
import { registerSprintRoutes } from './api/sprints.js';
import { registerSuggestionRoutes } from './api/suggestions.js';
import { registerAutonomyRoute } from './api/autonomy.js';
import { registerInviteRoutes } from './api/invites.js';
import { registerResetRoutes } from './api/resets.js';
import { registerSetupRoutes } from './api/setup.js';
import { registerStreamRoute } from './api/stream.js';
import type { HealthProbe } from './api/health.js';
import type { ChatService } from './anson/chat.js';
import type { WizardService } from './anson/wizard.js';
import { registerSessionHook } from './auth/hook.js';
import type { AuthService } from './auth/hook.js';
import { LINK_GONE_MESSAGE } from './auth/link-token.js';
import { createSetupCode } from './auth/setup-code.js';
import type { SetupCode } from './auth/setup-code.js';
import type { LogLevel } from './config.js';
import { fastifyLoggingOptions, registerRequestLogging } from './logging.js';
import type { ProviderService } from './providers/service.js';
import { registerCsrf } from './security/csrf.js';
import type { CsrfOptions } from './security/csrf.js';
import { applyBaseSecurityHeaders, registerSecurityHeaders } from './security/headers.js';
import { createOriginPolicy, registerHostRule } from './security/origin.js';
import { registerRateLimit } from './security/rate-limit.js';
import type { RateLimitOptions } from './security/rate-limit.js';
import type { SseHub } from './sse/hub.js';

export interface AppDeps {
  version: string;
  health: HealthProbe;
  logLevel?: LogLevel;
  /** Log destination, for tests. */
  logStream?: Writable;
  /** Directory with the built SPA (`dist/web`). Unset: no static serving. */
  webRoot?: string;
  /** Maximum request body in bytes. Default 1 MiB. */
  bodyLimit?: number;
  /** Proxy addresses whose forwarded headers are trusted. Default none. */
  trustProxy?: string[];
  /** `ANSON_PUBLIC_URL`: its host is allowed and its origin is a valid Origin. */
  publicUrl?: string;
  /** `ANSON_ALLOWED_HOSTS`: extra hostnames for the Host rule. */
  allowedHosts?: string[];
  /** The auth layer: session lookup, CSRF token, rate-limit identity, session hook and the auth routes. */
  auth?: AuthService;
  /** The first-run setup code (main.ts makes it when no human user exists). Default: none, so the setup endpoint answers 403 to every code. */
  setupCode?: SetupCode;
  /** Called for every route registered, so a test can audit the real route table. */
  onRoute?: (route: RouteOptions) => void;
  /** Session CSRF token lookup when `auth` is not given (contract in `CsrfOptions`). */
  csrfTokenFor?: CsrfOptions['csrfTokenFor'];
  /** Rate-limit key identity and test overrides. */
  rateLimit?: RateLimitOptions;
  /** The live-update hub (needs `auth`): serves `GET /api/boards/:key/stream` and ends every
   * stream when the app closes. main.ts feeds it from the LISTEN bridge. Default: no stream route. */
  sse?: SseHub;
  /** The provider and tier admin service (needs `auth`): serves `/api/admin/providers` and
   * `/api/admin/tiers`. main.ts builds it from the model runtime. Default: no such routes. */
  providers?: ProviderService;
  /** The Anson chat service (needs `auth`): serves `/api/boards/:key/anson/...` and stops its runs
   * when the app closes. main.ts builds it from the model runtime. Default: no chat routes. */
  chat?: ChatService;
  /** The wizard's project interview (needs `auth`; owners only): `/api/boards/:key/anson/wizard/...`. */
  wizard?: WizardService;
}

const DEFAULT_PUBLIC_URL = 'http://localhost:3000';
export const REQUEST_ID_HEADER = 'x-request-id';
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/** Accepts a sane client-supplied id, otherwise generates one. */
function requestIdFor(request: { headers: IncomingHttpHeaders }): string {
  const supplied = request.headers[REQUEST_ID_HEADER];
  return typeof supplied === 'string' && REQUEST_ID_PATTERN.test(supplied)
    ? supplied
    : randomUUID();
}

const LINK_TOKEN_ROUTES: readonly { method: string; path: RegExp }[] = [
  { method: 'GET', path: /^\/api\/invites\/[^/]*$/ },
  { method: 'POST', path: /^\/api\/invites\/[^/]*\/(?:accept|join)$/ },
  { method: 'POST', path: /^\/api\/auth\/reset\/[^/]*$/ },
];

/** The invite preview, invite accept and reset-use routes, judged by the raw path. */
function isLinkTokenRoute(method: string, url: string): boolean {
  const pathOnly = url.split('?')[0] ?? '';
  return LINK_TOKEN_ROUTES.some((r) => r.method === method && r.path.test(pathOnly));
}

function isApiPath(url: string): boolean {
  const pathOnly = url.split('?')[0] ?? '';
  return pathOnly === '/api' || pathOnly.startsWith('/api/');
}

function isSpaRequest(request: FastifyRequest): boolean {
  return (request.method === 'GET' || request.method === 'HEAD') && !isApiPath(request.url);
}

/** Builds the Fastify app (not yet listening). Routes may be added before the first request. */
export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({
    ...fastifyLoggingOptions(deps.logLevel ?? 'info', deps.logStream),
    requestIdHeader: false,
    // Bad URLs and similar errors raised before routing still get the design 5.4 body.
    frameworkErrors: (error, request, reply) => {
      void reply.header(REQUEST_ID_HEADER, request.id);
      applyBaseSecurityHeaders(request, reply);
      // A link with trailing junk (too long for a route parameter, or badly percent-encoded) is a
      // dead link like any other, not a malformed request.
      if (isLinkTokenRoute(request.method, request.url)) {
        void reply.header('cache-control', 'no-store');
        void (reply as FastifyReply)
          .status(410)
          .send(errorBody(commandError('gone', LINK_GONE_MESSAGE), request.id));
        return;
      }
      const body = errorBody(
        commandError('validation_failed', 'The request is not valid.'),
        request.id,
      );
      const status: number = error.statusCode ?? 400;
      void (reply as FastifyReply).status(status).send(body);
    },
    genReqId: requestIdFor,
    bodyLimit: deps.bodyLimit ?? 1_048_576,
    ...(deps.trustProxy !== undefined && deps.trustProxy.length > 0
      ? { trustProxy: deps.trustProxy }
      : {}),
  });

  if (deps.sse && !deps.auth)
    throw new Error('buildApp: `sse` needs `auth` (the stream route needs a session)');
  if (deps.providers && !deps.auth) {
    throw new Error('buildApp: `providers` needs `auth` (the routes are admin only)');
  }
  if (deps.chat && !deps.auth) throw new Error('buildApp: `chat` needs `auth` (members only)');
  if (deps.wizard && !deps.auth) throw new Error('buildApp: `wizard` needs `auth` (owners only)');
  const onRoute = deps.onRoute;
  if (onRoute) app.addHook('onRoute', onRoute);
  app.addHook('onRequest', (request, reply, done) => {
    void reply.header(REQUEST_ID_HEADER, request.id);
    done();
  });
  registerRequestLogging(app);
  app.setErrorHandler(handleError);

  const policy = createOriginPolicy({
    publicUrl: deps.publicUrl ?? DEFAULT_PUBLIC_URL,
    allowedHosts: deps.allowedHosts ?? [],
  });
  // Headers first, so the Host and CSRF rejections below carry them too.
  registerSecurityHeaders(app);
  registerHostRule(app, policy);
  // Right after the Host rule and before CSRF and the session lookup: the IP limit counts every request.
  registerRateLimit(
    app,
    deps.auth
      ? { ...deps.rateLimit, identify: deps.rateLimit?.identify ?? deps.auth.identify }
      : deps.rateLimit,
  );
  const csrfTokenFor = deps.auth?.csrfTokenFor ?? deps.csrfTokenFor;
  registerCsrf(app, { policy, ...(csrfTokenFor ? { csrfTokenFor } : {}) });
  // After the CSRF hook: a session request with a bad token is a 403 before it is anything else.
  if (deps.auth) registerSessionHook(app, deps.auth);

  const webRoot = deps.webRoot;
  app.setNotFoundHandler((request, reply) => {
    if (webRoot !== undefined && isSpaRequest(request)) {
      return reply.sendFile('index.html');
    }
    return reply.status(404).send(errorBody(commandError('not_found', 'Not found.'), request.id));
  });

  registerHealthRoute(app, deps.health, deps.version);
  if (deps.auth) {
    registerAuthRoutes(app, deps.auth);
    registerSetupRoutes(app, deps.auth, deps.setupCode ?? createSetupCode(null));
    const links = { policy, publicUrl: deps.publicUrl ?? DEFAULT_PUBLIC_URL };
    registerInviteRoutes(app, deps.auth, links);
    registerBoardInviteRoutes(app, deps.auth, links);
    registerBoardRoutes(app, deps.auth);
    registerCommandRoute(app, deps.auth);
    registerItemRoutes(app, deps.auth);
    registerMemoryRoutes(app, deps.auth);
    registerProposalRoutes(app, deps.auth);
    registerSuggestionRoutes(app, deps.auth);
    registerAutonomyRoute(app, deps.auth);
    registerSprintRoutes(app, deps.auth);
    registerEventRoutes(app, deps.auth);
    registerActivityRoutes(app, deps.auth);
    registerResetRoutes(app, deps.auth, links);
    registerAdminUserRoutes(app, deps.auth);
    if (deps.providers) registerAdminProviderRoutes(app, deps.providers);
    registerAnsonStatusRoute(app, deps.auth);
    if (deps.chat) registerAnsonChatRoutes(app, deps.auth, deps.chat);
    if (deps.wizard) registerAnsonWizardRoutes(app, deps.auth, deps.wizard);
    registerAccountRoutes(app, deps.auth);
    if (deps.sse) registerStreamRoute(app, deps.auth, deps.sse);
  }

  if (webRoot !== undefined) {
    void app.register(fastifyStatic, { root: webRoot, index: ['index.html'] });
  }
  return app;
}
