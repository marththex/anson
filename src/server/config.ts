import { isIP } from 'node:net';
import path from 'node:path';
import { z } from 'zod';
import { err, ok, type FieldError, type Result } from '../shared/index.js';
import { SecretValue } from './security/secret-value.js';

export type CookieSecure = 'always' | 'auto' | 'never';

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface Config {
  port: number;
  host: string;
  /** Owner connection URL (carries a password). */
  databaseUrl?: SecretValue;
  /** Runtime connection URL (carries a password). */
  runtimeDatabaseUrl?: SecretValue;
  /** Absolute directory holding the secrets file. */
  dataDir: string;
  publicUrl: string;
  cookieSecure: CookieSecure;
  worker: boolean;
  caBundle?: string;
  /** Proxy URLs can carry credentials. */
  httpsProxy?: SecretValue;
  httpProxy?: SecretValue;
  noProxy?: string;
  chromiumPath?: string;
  logLevel: LogLevel;
  allowedHosts: string[];
  trustProxy: string[];
  setupCode?: SecretValue;
  setupCodeFile?: string;
}

export type Env = Readonly<Record<string, string | undefined>>;

export interface ConfigOptions {
  /** Directory that relative paths resolve against. Defaults to `process.cwd()`. */
  cwd?: string;
}

/** Readable list of config problems; messages never contain the offending values. */
export class ConfigError extends Error {
  readonly problems: FieldError[];

  constructor(problems: FieldError[]) {
    super(
      `Invalid configuration:\n${problems.map((p) => `  - ${p.path}: ${p.message}`).join('\n')}`,
    );
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

const CONTAINER_DATA_DIR = '/data';
const DEV_DATA_DIR = '.anson-dev';

function splitList(value: string): string[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function isValidIpOrCidr(entry: string): boolean {
  const slash = entry.indexOf('/');
  if (slash === -1) return isIP(entry) !== 0;
  const family = isIP(entry.slice(0, slash));
  const bits = entry.slice(slash + 1);
  if (family === 0 || !/^\d{1,3}$/.test(bits)) return false;
  return Number(bits) <= (family === 4 ? 32 : 128);
}

const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

/** Empty strings count as unset. */
const optionalText = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v === '' ? undefined : v));

const flag = z
  .string()
  .optional()
  .transform((v, ctx) => {
    if (v === undefined || v === '') return true;
    const lower = v.toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(lower)) return true;
    if (['0', 'false', 'no', 'off'].includes(lower)) return false;
    ctx.addIssue({ code: 'custom', message: 'must be 1 or 0' });
    return z.NEVER;
  });

const port = z
  .string()
  .optional()
  .transform((v, ctx) => {
    if (v === undefined || v === '') return 3000;
    if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > 65535) {
      ctx.addIssue({ code: 'custom', message: 'must be an integer from 1 to 65535' });
      return z.NEVER;
    }
    return Number(v);
  });

const trustProxy = z
  .string()
  .optional()
  .transform((v, ctx) => {
    const entries = splitList(v ?? '');
    if (!entries.every(isValidIpOrCidr)) {
      ctx.addIssue({ code: 'custom', message: 'must be comma-separated IP addresses or CIDRs' });
      return z.NEVER;
    }
    return entries;
  });

const allowedHosts = z
  .string()
  .optional()
  .transform((v, ctx) => {
    const entries = splitList(v ?? '').map((h) => h.toLowerCase());
    if (!entries.every((h) => HOSTNAME.test(h))) {
      ctx.addIssue({ code: 'custom', message: 'must be comma-separated hostnames (no port)' });
      return z.NEVER;
    }
    return entries;
  });

function urlWith(protocols: string[], message: string) {
  return optionalText.refine((v) => {
    if (v === undefined) return true;
    try {
      return protocols.includes(new URL(v).protocol);
    } catch {
      return false;
    }
  }, message);
}

const POSTGRES_URL = ['postgres:', 'postgresql:'];

/** One schema for every variable in design 17.1 that the server reads. */
const envSchema = z.object({
  PORT: port,
  HOST: optionalText,
  NODE_ENV: optionalText,
  DATABASE_URL: urlWith(POSTGRES_URL, 'must be a postgres:// URL'),
  ANSON_DATABASE_URL: urlWith(POSTGRES_URL, 'must be a postgres:// URL'),
  ANSON_DATA_DIR: optionalText,
  ANSON_PUBLIC_URL: urlWith(['http:', 'https:'], 'must be an http:// or https:// URL'),
  ANSON_ENCRYPTION_KEY: optionalText,
  ANSON_DB_PASSWORD: optionalText,
  ANSON_COOKIE_SECURE: z.enum(['always', 'auto', 'never']).optional(),
  ANSON_WORKER: flag,
  ANSON_CA_BUNDLE: optionalText,
  HTTPS_PROXY: optionalText,
  HTTP_PROXY: optionalText,
  NO_PROXY: optionalText,
  CHROMIUM_PATH: optionalText,
  LOG_LEVEL: z.enum(LOG_LEVELS).optional(),
  ANSON_ALLOWED_HOSTS: allowedHosts,
  ANSON_TRUST_PROXY: trustProxy,
  ANSON_SETUP_CODE: optionalText,
  ANSON_SETUP_CODE_FILE: optionalText,
});

/** Zod messages can quote the input (a URL with a password); use fixed text for those. */
function describeIssue(issue: z.core.$ZodIssue): string {
  if (issue.code === 'invalid_value') return `must be one of: ${issue.values.join(', ')}`;
  if (issue.code === 'custom') return issue.message;
  return 'is invalid';
}

/**
 * Parses the environment into a Config. Never throws for bad input and never echoes values
 * in error text, since values can be secrets or carry credentials (database URLs).
 */
export function parseConfig(
  env: Env = process.env,
  options: ConfigOptions = {},
): Result<Config, ConfigError> {
  // Compose passes unset optional variables as empty strings (`${VAR:-}`): same as unset.
  const present: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && value !== '') present[key] = value;
  }
  const parsed = envSchema.safeParse(present);
  if (!parsed.success) {
    return err(
      new ConfigError(
        parsed.error.issues.map((issue) => ({
          path: String(issue.path[0] ?? 'env'),
          message: describeIssue(issue),
        })),
      ),
    );
  }
  const e = parsed.data;
  const cwd = options.cwd ?? process.cwd();
  const container = e.NODE_ENV === 'production';
  const dataDir = e.ANSON_DATA_DIR ?? (container ? CONTAINER_DATA_DIR : DEV_DATA_DIR);

  const config: Config = {
    port: e.PORT,
    host: e.HOST ?? (container ? '0.0.0.0' : '127.0.0.1'),
    dataDir: path.resolve(cwd, dataDir),
    publicUrl: (e.ANSON_PUBLIC_URL ?? `http://localhost:${e.PORT}`).replace(/\/+$/, ''),
    cookieSecure: e.ANSON_COOKIE_SECURE ?? 'auto',
    worker: e.ANSON_WORKER,
    logLevel: e.LOG_LEVEL ?? 'info',
    allowedHosts: e.ANSON_ALLOWED_HOSTS,
    trustProxy: e.ANSON_TRUST_PROXY,
  };
  if (e.DATABASE_URL !== undefined) config.databaseUrl = new SecretValue(e.DATABASE_URL);
  if (e.ANSON_DATABASE_URL !== undefined)
    config.runtimeDatabaseUrl = new SecretValue(e.ANSON_DATABASE_URL);
  // ANSON_ENCRYPTION_KEY and ANSON_DB_PASSWORD are read by ensureSecrets(), not held here.
  if (e.ANSON_CA_BUNDLE !== undefined) config.caBundle = e.ANSON_CA_BUNDLE;
  if (e.HTTPS_PROXY !== undefined) config.httpsProxy = new SecretValue(e.HTTPS_PROXY);
  if (e.HTTP_PROXY !== undefined) config.httpProxy = new SecretValue(e.HTTP_PROXY);
  if (e.NO_PROXY !== undefined) config.noProxy = e.NO_PROXY;
  if (e.CHROMIUM_PATH !== undefined) config.chromiumPath = e.CHROMIUM_PATH;
  if (e.ANSON_SETUP_CODE !== undefined) config.setupCode = new SecretValue(e.ANSON_SETUP_CODE);
  if (e.ANSON_SETUP_CODE_FILE !== undefined) config.setupCodeFile = e.ANSON_SETUP_CODE_FILE;
  return ok(config);
}

/** Parses or throws a ConfigError: for the process entry point, which should fail fast. */
export function loadConfig(env: Env = process.env, options: ConfigOptions = {}): Config {
  const result = parseConfig(env, options);
  if (!result.ok) throw result.error;
  return result.value;
}
