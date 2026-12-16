import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(process.cwd(), 'scripts', 'check-dco.mjs');

describe('check-dco.mjs', () => {
  let repo: string;
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  const commit = (message: string): void => {
    writeFileSync(join(repo, 'f.txt'), `${message}\n${Math.random()}`);
    git('add', '.');
    git('commit', '-q', '--no-gpg-sign', '-m', message);
  };
  const check = (range: string): { status: number | null; stderr: string; stdout: string } =>
    spawnSync(process.execPath, [SCRIPT, range], { cwd: repo, encoding: 'utf8' });

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'dco-'));
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'dev@example.com');
    git('config', 'user.name', 'Dev');
    git('config', 'core.autocrlf', 'false');
    commit('base\n\nSigned-off-by: Dev <dev@example.com>');
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it('passes when every commit in the range is signed off', () => {
    commit('one\n\nSigned-off-by: Dev <dev@example.com>');
    commit('two\n\nSigned-off-by: Other Dev <other@example.org>');
    const result = check('HEAD~2..HEAD');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('2 commit(s)');
  });

  it('fails and names the unsigned commit', () => {
    commit('signed\n\nSigned-off-by: Dev <dev@example.com>');
    commit('unsigned work');
    const result = check('HEAD~2..HEAD');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('unsigned work');
    expect(result.stderr).toContain('1 of 2');
  });

  it('rejects a malformed trailer', () => {
    commit('bad\n\nSigned-off-by: nobody');
    expect(check('HEAD~1..HEAD').status).toBe(1);
  });

  it('passes on an empty range and exits 2 on a bad range or missing argument', () => {
    expect(check('HEAD..HEAD').status).toBe(0);
    expect(check('nonexistent..HEAD').status).toBe(2);
    const noArg = spawnSync(process.execPath, [SCRIPT], { cwd: repo, encoding: 'utf8' });
    expect(noArg.status).toBe(2);
  });
});
