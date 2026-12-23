import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { cleanStaleTestDirs } from './embedded-pg.js';

/** The pid of a process that has already exited. */
function deadPid(): number {
  const result = spawnSync(process.execPath, ['-e', '0']);
  if (result.pid === undefined) throw new Error('no pid');
  return result.pid;
}

describe('cleanStaleTestDirs', () => {
  let temp: string;
  let root: string;
  let outside: string;
  const children: ChildProcess[] = [];

  beforeEach(() => {
    temp = mkdtempSync(path.join(tmpdir(), 'anson-stale-'));
    root = path.join(temp, '.anson-dev');
    outside = path.join(temp, 'outside');
    mkdirSync(root);
    mkdirSync(outside);
  });
  afterEach(() => {
    for (const child of children.splice(0)) child.kill();
    rmSync(temp, { recursive: true, force: true });
  });

  const make = (name: string): string => {
    const dir = path.join(root, name);
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'marker'), 'x');
    return dir;
  };

  it('removes dirs of a dead pid, with or without a label', () => {
    const pid = deadPid();
    const dirs = [
      make(`pg-test-${pid}`),
      make(`pg-test-${pid}-seeded`),
      make(`e2e-${pid}`),
      make(`e2e-${pid}-seeded`),
      make(`pg-itest-${pid}`),
    ];
    cleanStaleTestDirs(root);
    for (const dir of dirs) expect(existsSync(dir)).toBe(false);
  });

  it('keeps dirs of this process and of a running process', () => {
    const live = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    children.push(live);
    const keep = [
      make(`pg-test-${process.pid}`),
      make(`e2e-${process.pid}-seeded`),
      make(`pg-test-${live.pid}`),
      make(`e2e-${live.pid}-seeded`),
    ];
    cleanStaleTestDirs(root);
    for (const dir of keep) expect(existsSync(dir)).toBe(true);
  });

  it('ignores names without a pid and names that are not harness dirs', () => {
    const keep = [
      make('pg-test-abc'),
      make('pg-test--seeded'),
      make('e2e-'),
      make('pg'),
      make(`other-${deadPid()}`),
    ];
    cleanStaleTestDirs(root);
    for (const dir of keep) expect(existsSync(dir)).toBe(true);
  });

  it('never touches anything outside the dev root', () => {
    const pid = deadPid();
    const file = path.join(outside, `pg-test-${pid}`);
    mkdirSync(file);
    make(`pg-test-${pid}`);
    cleanStaleTestDirs(root);
    expect(existsSync(file)).toBe(true);
    expect(existsSync(outside)).toBe(true);
  });
});
