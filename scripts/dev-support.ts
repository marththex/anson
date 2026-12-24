// Shared helpers for `npm run dev` (scripts/dev.ts) and scripts/e2e-server.ts: argument and env
// parsing, a child-process group that is always torn down (Windows and POSIX), and HTTP polling.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';

export type Env = Readonly<Record<string, string | undefined>>;

const SETUP_CODE_PATTERN = /Anson setup code: ([A-Z0-9]{4}-[A-Z0-9]{4})/;

/** The one-time setup code in server output, if the text holds it. */
export function extractSetupCode(text: string): string | undefined {
  return SETUP_CODE_PATTERN.exec(text)?.[1];
}

export function loopbackUrl(port: number): string {
  return `http://127.0.0.1:${port}`;
}

/** Parses a TCP port; undefined when unset or empty, throws on anything else that is not valid. */
export function parsePort(name: string, value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined;
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
    throw new Error(`${name} must be an integer from 1 to 65535.`);
  }
  return Number(value);
}

/** Variables that must not leak from the calling shell into a throwaway server. */
const SERVER_ENV_STRIP = [
  'DATABASE_URL',
  'ANSON_DATABASE_URL',
  'ANSON_DATA_DIR',
  'ANSON_PUBLIC_URL',
  'ANSON_SETUP_CODE',
  'ANSON_SETUP_CODE_FILE',
  'ANSON_ENCRYPTION_KEY',
  'ANSON_DB_PASSWORD',
  'ANSON_ALLOWED_HOSTS',
  'ANSON_TRUST_PROXY',
  'NODE_ENV',
  'HOST',
  'PORT',
];

export interface ServerEnvOptions {
  databaseUrl: string;
  /** Port of the API server; it always binds to loopback. */
  apiPort: number;
  /** The URL the browser uses (the Vite URL in dev, the server URL in e2e). */
  publicUrl: string;
  dataDir?: string;
  /** Keep the caller's ANSON_* and DATABASE_URL settings instead of stripping them (dev). */
  keepAnsonEnv?: boolean;
}

/** Environment for the Anson server child: loopback only, public URL set for the Origin rules. */
export function buildServerEnv(base: Env, o: ServerEnvOptions): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (!o.keepAnsonEnv && SERVER_ENV_STRIP.includes(key)) continue;
    env[key] = value;
  }
  env.DATABASE_URL = o.databaseUrl;
  env.HOST = '127.0.0.1';
  env.PORT = String(o.apiPort);
  env.ANSON_PUBLIC_URL = o.publicUrl;
  if (o.dataDir !== undefined) env.ANSON_DATA_DIR = o.dataDir;
  return env;
}

export interface E2eArgs {
  selfTest: boolean;
  /** Run `npm run build` first. The default, so Playwright never tests a stale `dist/`. */
  build: boolean;
  /** Fixed server port; default a free one. */
  port: number | undefined;
  /** Port for the fake model server. A fake exists only when a port is given; undefined means none is started. */
  fakeLlmPort: number | undefined;
  /** File the setup code is written to (`ANSON_SETUP_CODE_FILE`). */
  setupCodeFile: string | undefined;
  /** Shut down when stdin closes (the parent died). */
  exitOnStdinClose: boolean;
  /** Seed the DEMO board (demo-alex, an Admin and board Owner) after the migrations. */
  seedDemo: boolean;
}

export function parseE2eArgs(argv: readonly string[], env: Env): E2eArgs {
  const args: E2eArgs = {
    selfTest: false,
    build: env.ANSON_E2E_BUILD !== '0',
    port: parsePort('ANSON_E2E_PORT', env.ANSON_E2E_PORT),
    fakeLlmPort: parsePort('ANSON_E2E_FAKE_LLM_PORT', env.ANSON_E2E_FAKE_LLM_PORT),
    setupCodeFile: env.ANSON_SETUP_CODE_FILE === '' ? undefined : env.ANSON_SETUP_CODE_FILE,
    exitOnStdinClose: false,
    seedDemo: env.ANSON_E2E_SEED_DEMO === '1',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--self-test') args.selfTest = true;
    else if (arg === '--build') args.build = true;
    else if (arg === '--no-build') args.build = false;
    else if (arg === '--exit-on-stdin-close') args.exitOnStdinClose = true;
    else if (arg === '--seed-demo') args.seedDemo = true;
    else if (arg === '--port') args.port = parsePort('--port', argv[++i]);
    else if (arg === '--fake-llm-port') args.fakeLlmPort = parsePort('--fake-llm-port', argv[++i]);
    else if (arg === '--setup-code-file') args.setupCodeFile = argv[++i];
    else throw new Error(`Unknown argument "${String(arg)}".`);
  }
  return args;
}

/** Absolute path of a file inside node_modules (run with `process.execPath`, no shell). */
export function nodeModuleScript(...segments: string[]): string {
  return path.join(process.cwd(), 'node_modules', ...segments);
}

/** Kills a process and everything it started. */
export function killTree(pid: number, signal: NodeJS.Signals = 'SIGKILL', group = true): void {
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/pid', String(pid), '/f', '/t'], { stdio: 'ignore' });
    } else {
      // A detached child leads its own process group (pid is the group id).
      process.kill(group ? -pid : pid, signal);
    }
  } catch {
    // already gone
  }
}

export interface SpawnOptions {
  env: Record<string, string>;
  /** Called with every complete line of stdout and stderr. */
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
  /** Which output lines are copied to our stdout/stderr with a `[name]` prefix. */
  forward?: 'all' | 'stderr' | 'none';
  /** POSIX only. Default true: own process group, so the whole tree can be killed (dev, whose
   * `tsx watch` has grandchildren). false keeps the child in our group, so a group kill of the
   * parent (Playwright's SIGKILL of the webServer group) takes it too. Windows ignores it. */
  detached?: boolean;
}

export interface ManagedChild {
  name: string;
  pid: number;
  /** Resolves with the exit code (null when killed by a signal). */
  exited: Promise<number | null>;
  hasExited(): boolean;
}

function lineReader(onLine: (line: string) => void): { push(chunk: string): void; end(): void } {
  let buffer = '';
  return {
    push(chunk) {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index !== -1) {
        onLine(buffer.slice(0, index).replace(/\r$/, ''));
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
      }
    },
    end() {
      if (buffer !== '') onLine(buffer.replace(/\r$/, ''));
      buffer = '';
    },
  };
}

/** Child processes that are stopped together. `killNow` is synchronous and safe in `exit`. */
export class ProcessGroup {
  private readonly running = new Map<number, ChildProcess>();
  private readonly ownGroup = new Set<number>();

  spawnNode(name: string, args: string[], options: SpawnOptions): ManagedChild {
    const child = spawn(process.execPath, args, {
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32' && options.detached !== false,
      windowsHide: true,
    });
    const pid = child.pid;
    if (pid === undefined) throw new Error(`Could not start ${name}.`);
    this.running.set(pid, child);
    if (process.platform !== 'win32' && options.detached !== false) {
      this.ownGroup.add(pid);
    }
    const forward = options.forward ?? 'all';
    const readers = (['stdout', 'stderr'] as const).map((stream) => {
      const reader = lineReader((line) => {
        options.onLine?.(line, stream);
        if (forward === 'all' || (forward === 'stderr' && stream === 'stderr')) {
          const out = stream === 'stdout' ? process.stdout : process.stderr;
          out.write(`[${name}] ${line}\n`);
        }
      });
      child[stream].setEncoding('utf8');
      child[stream].on('data', (chunk: string) => reader.push(chunk));
      return reader;
    });
    let done = false;
    const exited = new Promise<number | null>((resolve) => {
      child.once('close', (code) => {
        done = true;
        for (const reader of readers) reader.end();
        this.running.delete(pid);
        resolve(code);
      });
      child.once('error', () => {
        done = true;
        this.running.delete(pid);
        resolve(null);
      });
    });
    return { name, pid, exited, hasExited: () => done };
  }

  get size(): number {
    return this.running.size;
  }

  /** Synchronous hard kill of every child tree. */
  killNow(): void {
    for (const pid of [...this.running.keys()]) killTree(pid, 'SIGKILL', this.ownGroup.has(pid));
    this.running.clear();
  }

  /** Asks children to stop (POSIX SIGTERM; Windows has no gentle option), then kills stragglers. */
  async stop(graceMs = 5000): Promise<void> {
    const children = [...this.running.values()];
    if (children.length === 0) return;
    const closed = Promise.all(
      children.map((c) => new Promise<void>((resolve) => c.once('close', () => resolve()))),
    );
    for (const c of children) {
      if (c.pid !== undefined)
        killTree(
          c.pid,
          process.platform === 'win32' ? 'SIGKILL' : 'SIGTERM',
          this.ownGroup.has(c.pid),
        );
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, graceMs);
    });
    await Promise.race([closed, timeout]);
    clearTimeout(timer);
    this.killNow();
    let last: NodeJS.Timeout | undefined;
    await Promise.race([
      closed,
      new Promise<void>((resolve) => {
        last = setTimeout(resolve, 2000);
      }),
    ]);
    clearTimeout(last);
  }
}

export interface WaitOptions {
  timeoutMs: number;
  intervalMs?: number;
  /** Return false to stop waiting early (the process under test died). */
  stillAlive?: () => boolean;
  fetchFn?: typeof fetch;
}

/** Polls a URL until it answers 2xx. Throws on timeout or when `stillAlive` turns false. */
export async function waitForHttp(url: string, options: WaitOptions): Promise<void> {
  const fetchFn = options.fetchFn ?? fetch;
  const deadline = Date.now() + options.timeoutMs;
  for (;;) {
    if (options.stillAlive && !options.stillAlive()) {
      throw new Error(`Process exited before ${url} was ready.`);
    }
    try {
      const res = await fetchFn(url, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${url}.`);
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 250));
  }
}

/** Polls `check` until it returns a value. Throws on timeout or when `stillAlive` turns false. */
export async function waitFor<T>(
  check: () => T | undefined,
  options: { timeoutMs: number; what: string; stillAlive?: () => boolean },
): Promise<T> {
  const deadline = Date.now() + options.timeoutMs;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (options.stillAlive && !options.stillAlive()) {
      throw new Error(`Process exited before ${options.what}.`);
    }
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${options.what}.`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
