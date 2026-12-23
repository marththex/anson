import { createServer } from 'node:http';
import {
  ProcessGroup,
  buildServerEnv,
  extractSetupCode,
  loopbackUrl,
  parseE2eArgs,
  parsePort,
  waitFor,
  waitForHttp,
} from './dev-support.js';

describe('extractSetupCode', () => {
  it('finds the code in the line the server prints', () => {
    expect(extractSetupCode('x\nAnson setup code: AB12-CD34 (open /setup)\n')).toBe('AB12-CD34');
  });
  it('returns undefined without a code', () => {
    expect(extractSetupCode('Anson setup code: nope')).toBeUndefined();
  });
});

describe('parsePort', () => {
  it('accepts valid ports and treats empty as unset', () => {
    expect(parsePort('P', '5173')).toBe(5173);
    expect(parsePort('P', '')).toBeUndefined();
    expect(parsePort('P', undefined)).toBeUndefined();
  });
  it('rejects bad values', () => {
    for (const bad of ['0', '65536', 'abc', '1.5', '-3']) {
      expect(() => parsePort('P', bad)).toThrow(/P must be/);
    }
  });
});

describe('buildServerEnv', () => {
  const base = {
    PATH: '/bin',
    DATABASE_URL: 'postgres://other',
    ANSON_SETUP_CODE: 'LEAK-LEAK',
    HOST: '0.0.0.0',
    NODE_ENV: 'production',
    UNDEF: undefined,
  };
  it('binds loopback, sets the public URL and strips caller settings', () => {
    const env = buildServerEnv(base, {
      databaseUrl: 'postgres://mine',
      apiPort: 4000,
      publicUrl: loopbackUrl(4000),
      dataDir: '/tmp/d',
    });
    expect(env).toEqual({
      PATH: '/bin',
      DATABASE_URL: 'postgres://mine',
      HOST: '127.0.0.1',
      PORT: '4000',
      ANSON_PUBLIC_URL: 'http://127.0.0.1:4000',
      ANSON_DATA_DIR: '/tmp/d',
    });
  });
  it('keeps caller ANSON settings when asked, but never HOST or PORT', () => {
    const env = buildServerEnv(base, {
      databaseUrl: 'postgres://mine',
      apiPort: 4000,
      publicUrl: 'http://127.0.0.1:5173',
      keepAnsonEnv: true,
    });
    expect(env.ANSON_SETUP_CODE).toBe('LEAK-LEAK');
    expect(env.HOST).toBe('127.0.0.1');
    expect(env.PORT).toBe('4000');
  });
});

describe('parseE2eArgs', () => {
  it('defaults to a plain run', () => {
    expect(parseE2eArgs([], {})).toEqual({
      selfTest: false,
      build: true,
      port: undefined,
      fakeLlmPort: undefined,
      setupCodeFile: undefined,
      exitOnStdinClose: false,
      seedDemo: false,
    });
  });
  it('reads flags and env', () => {
    const args = parseE2eArgs(
      ['--self-test', '--build', '--port', '8123', '--setup-code-file', 'x.txt'],
      { ANSON_E2E_FAKE_LLM_PORT: '9000', ANSON_SETUP_CODE_FILE: 'ignored.txt' },
    );
    expect(args).toMatchObject({
      selfTest: true,
      build: true,
      port: 8123,
      fakeLlmPort: 9000,
      setupCodeFile: 'x.txt',
    });
    expect(parseE2eArgs([], { ANSON_SETUP_CODE_FILE: 'f.txt' }).setupCodeFile).toBe('f.txt');
    expect(parseE2eArgs([], { ANSON_E2E_BUILD: '0' }).build).toBe(false);
    expect(parseE2eArgs(['--no-build'], {}).build).toBe(false);
    expect(parseE2eArgs(['--no-build', '--build'], {}).build).toBe(true);
    expect(parseE2eArgs(['--seed-demo'], {}).seedDemo).toBe(true);
    expect(parseE2eArgs([], { ANSON_E2E_SEED_DEMO: '1' }).seedDemo).toBe(true);
  });
  it('rejects unknown arguments and bad ports', () => {
    expect(() => parseE2eArgs(['--nope'], {})).toThrow(/Unknown argument/);
    expect(() => parseE2eArgs(['--port', 'x'], {})).toThrow(/--port/);
  });
});

describe('waitFor and waitForHttp', () => {
  it('waitFor returns the first defined value', async () => {
    let n = 0;
    await expect(
      waitFor(() => (++n > 2 ? 'ok' : undefined), { timeoutMs: 2000, what: 'x' }),
    ).resolves.toBe('ok');
  });
  it('waitFor fails on timeout and when the process died', async () => {
    await expect(waitFor(() => undefined, { timeoutMs: 60, what: 'thing' })).rejects.toThrow(
      /Timed out waiting for thing/,
    );
    await expect(
      waitFor(() => undefined, { timeoutMs: 2000, what: 'thing', stillAlive: () => false }),
    ).rejects.toThrow(/exited/);
  });
  it('waitForHttp resolves once the URL answers 2xx', async () => {
    let calls = 0;
    const server = createServer((_req, res) => {
      res.statusCode = ++calls < 3 ? 503 : 200;
      res.end('x');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      await waitForHttp(`http://127.0.0.1:${port}/`, { timeoutMs: 5000, intervalMs: 20 });
      expect(calls).toBe(3);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
  it('waitForHttp times out on a closed port', async () => {
    await expect(
      waitForHttp('http://127.0.0.1:1/', { timeoutMs: 100, intervalMs: 20 }),
    ).rejects.toThrow(/Timed out/);
  });
});

describe('ProcessGroup', () => {
  const sleeper = ['-e', 'console.log("up"); setInterval(() => {}, 1000)'];

  function alive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  it('captures lines and stops a child and its grandchild', async () => {
    const group = new ProcessGroup();
    const lines: string[] = [];
    const grandchild = [
      '-e',
      `const c = require('node:child_process').spawn(process.execPath, ${JSON.stringify(sleeper)}, { stdio: 'ignore' });
       console.log('gc ' + c.pid); setInterval(() => {}, 1000)`,
    ];
    const child = group.spawnNode('t', grandchild, {
      env: { PATH: process.env.PATH ?? '' },
      forward: 'none',
      onLine: (l) => lines.push(l),
    });
    const wf = waitFor;
    const gcLine = await wf(() => lines.find((l) => l.startsWith('gc ')), {
      timeoutMs: 10_000,
      what: 'grandchild pid',
    });
    const gcPid = Number(gcLine.slice(3));
    expect(alive(child.pid)).toBe(true);
    expect(alive(gcPid)).toBe(true);
    await group.stop(2000);
    await child.exited;
    expect(group.size).toBe(0);
    expect(child.hasExited()).toBe(true);
    // the grandchild may take a moment to be reaped
    await wf(() => (alive(gcPid) ? undefined : true), { timeoutMs: 5000, what: 'grandchild gone' });
  });

  it('killNow stops children synchronously and reports exit', async () => {
    const group = new ProcessGroup();
    const child = group.spawnNode('t', sleeper, {
      env: { PATH: process.env.PATH ?? '' },
      forward: 'none',
    });
    group.killNow();
    await child.exited;
    expect(alive(child.pid)).toBe(false);
  });

  it('stops a non-detached child, and the group kill of a parent takes it too', async () => {
    const group = new ProcessGroup();
    const child = group.spawnNode('t', sleeper, {
      env: { PATH: process.env.PATH ?? '' },
      forward: 'none',
      detached: false,
    });
    expect(alive(child.pid)).toBe(true);
    await group.stop(2000);
    await child.exited;
    expect(alive(child.pid)).toBe(false);
  });

  it('reports a normal exit code', async () => {
    const group = new ProcessGroup();
    const child = group.spawnNode('t', ['-e', 'process.exit(3)'], {
      env: { PATH: process.env.PATH ?? '' },
      forward: 'none',
    });
    await expect(child.exited).resolves.toBe(3);
  });
});
