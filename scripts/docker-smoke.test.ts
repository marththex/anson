import { readFileSync } from 'node:fs';

const script = readFileSync('scripts/docker-smoke.sh', 'utf8');
const code = script
  .split('\n')
  .filter((line) => !line.trim().startsWith('#'))
  .join('\n');

describe('docker-smoke.sh safety properties', () => {
  it('uses the dedicated anson-smoke project and a distinct subnet', () => {
    expect(code).toMatch(/^PROJECT=anson-smoke$/m);
    expect(code).toMatch(/^export COMPOSE_PROJECT_NAME="\$PROJECT"$/m);
    expect(code).toMatch(/^export ANSON_SUBNET=(?!172\.30\.77\.)\S+/m);
  });

  it('pins the project with -p on every teardown call', () => {
    const downs = code.match(/docker compose [^\n]*\bdown\b[^\n]*/g) ?? [];
    expect(downs.length).toBeGreaterThan(0);
    expect(downs.some((d) => d.includes('-p "$PROJECT"') && d.includes('-v'))).toBe(true);
  });

  it('tears down from an EXIT trap installed before the stack starts', () => {
    const trap = code.indexOf('trap cleanup EXIT');
    expect(trap).toBeGreaterThan(-1);
    expect(trap).toBeLessThan(code.indexOf('docker build'));
    expect(trap).toBeLessThan(code.indexOf('docker compose up'));
    expect(code).toMatch(/set -euo pipefail/);
  });

  it('never prunes or removes volumes, images or networks by itself', () => {
    expect(code).not.toMatch(/\bprune\b/);
    expect(code).not.toMatch(/\bvolume\s+rm\b/);
    expect(code).not.toMatch(/\b(rmi|network\s+rm|system\s+prune)\b/);
    expect(code).not.toMatch(/docker\s+(rm|stop|kill)\b/);
  });

  it('only mounts project-scoped volumes and keeps backups inside the repo', () => {
    for (const volume of code.match(/-v "[^"]*:\/data"/g) ?? []) {
      expect(volume).toContain('${PROJECT}_');
    }
    expect(code).toContain('.anson-dev/smoke-backup');
    expect(code).toContain('MSYS_NO_PATHCONV=1');
  });
});
