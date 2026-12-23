import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

interface Started {
  baseUrl: string;
  port: number;
  setupCode: string;
  setupCodeFile: string;
  dataDir: string;
  pgDir: string;
}

function killChild(child: ChildProcess): void {
  if (child.exitCode !== null || child.pid === undefined) return;
  try {
    execFileSync('taskkill', ['/pid', String(child.pid), '/f', '/t'], { stdio: 'ignore' });
  } catch {
    child.kill('SIGKILL');
  }
}

interface Ready {
  baseUrl: string;
  setupCodeFile: string;
}

// Real runs of the e2e server: the programmatic API (Playwright globalSetup and globalTeardown
// use it) and the process entry point with its stdin-close shutdown.
describe('scripts/e2e-server.ts', () => {
  beforeAll(() => {
    // `verify` runs the tests before the build, so build here when dist/ is missing.
    if (!existsSync('dist/server/main.js') || !existsSync('dist/web/index.html')) {
      execFileSync('npm run build', { shell: true, stdio: 'ignore' });
    }
  }, 180_000);

  it('startE2eServer starts a working server and stop() removes everything', async () => {
    // Jest cannot load the ESM-only embedded Postgres in-process, so a child runs the API.
    const tsx = path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const driver = `
      import { startE2eServer } from './scripts/e2e-server.ts';
      const s = await startE2eServer({ build: false });
      console.log('STARTED ' + JSON.stringify({ baseUrl: s.baseUrl, port: s.port, setupCode: s.setupCode,
        setupCodeFile: s.setupCodeFile, dataDir: s.dataDir, pgDir: s.pgDir }));
      process.stdin.resume();
      await new Promise((r) => process.stdin.once('end', r));
      await s.stop();
      console.log('STOPPED');
      process.exit(0);`;
    const child = spawn(process.execPath, [tsx, '--input-type=module', '-e', driver], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    try {
      let out = '';
      const exited = new Promise<number | null>((resolve) => child.once('close', resolve));
      const started = new Promise<Started>((resolve, reject) => {
        child.stdout.on('data', (d: Buffer) => {
          out += d.toString();
          const m = /STARTED (.*)/.exec(out);
          if (m?.[1]) resolve(JSON.parse(m[1]) as Started);
        });
        void exited.then(() => reject(new Error('exited before start')));
      });
      const server = await started;
      expect(server.baseUrl).toBe(`http://127.0.0.1:${server.port}`);
      expect((await fetch(`${server.baseUrl}/api/health`)).status).toBe(200);
      expect(server.setupCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
      expect(readFileSync(server.setupCodeFile, 'utf8').trim()).toBe(server.setupCode);
      expect(existsSync(server.pgDir)).toBe(true);
      child.stdin.end();
      expect(await exited).toBe(0);
      expect(out).toContain('STOPPED');
      await expect(fetch(`${server.baseUrl}/api/health`)).rejects.toThrow();
      expect(existsSync(server.dataDir)).toBe(false);
      expect(existsSync(server.pgDir)).toBe(false);
    } finally {
      killChild(child);
    }
  }, 90_000);

  it('the entry point stops cleanly and removes its dirs when stdin closes', async () => {
    const tsx = path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const child = spawn(
      process.execPath,
      [tsx, 'scripts/e2e-server.ts', '--no-build', '--exit-on-stdin-close'],
      { stdio: ['pipe', 'pipe', 'ignore'] },
    );
    try {
      let out = '';
      const exited = new Promise<number | null>((resolve) => child.once('close', resolve));
      const ready = new Promise<Ready>((resolve, reject) => {
        child.stdout.on('data', (d: Buffer) => {
          out += d.toString();
          const m = /ANSON_E2E_READY (.*)/.exec(out);
          if (m?.[1]) resolve(JSON.parse(m[1]) as Ready);
        });
        void exited.then(() => reject(new Error('exited before ready')));
      });
      const info = await ready;
      expect((await fetch(`${info.baseUrl}/api/health`)).status).toBe(200);
      child.stdin.end();
      expect(await exited).toBe(0);
      expect(existsSync(path.dirname(info.setupCodeFile))).toBe(false);
    } finally {
      killChild(child);
    }
  }, 90_000);

  it('--seed-demo starts a seeded instance (no setup code) and the self-test finds nothing left', () => {
    const tsx = path.join(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const out = execFileSync(
      process.execPath,
      [tsx, 'scripts/e2e-server.ts', '--no-build', '--seed-demo', '--self-test'],
      { encoding: 'utf8', timeout: 120_000 },
    );
    expect(out).toContain('e2e server self-test ok');
  }, 150_000);
});
