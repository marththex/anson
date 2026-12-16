import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';

type Doc = Record<string, unknown>;
const load = (path: string): Doc => parse(readFileSync(path, 'utf8')) as Doc;
const obj = (value: unknown): Doc => value as Doc;

const compose = load('compose.yaml');
const services = obj(compose['services']);
const WORKFLOWS = join('.github', 'workflows');
const workflowFiles = readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f));

describe('compose.yaml', () => {
  it('binds the published app port to 127.0.0.1 only', () => {
    const ports = obj(services['anson'])['ports'] as string[];
    expect(ports.length).toBeGreaterThan(0);
    for (const port of ports) expect(port).toMatch(/^127\.0\.0\.1:/);
  });

  it('does not publish Postgres', () => {
    expect(obj(services['postgres'])['ports']).toBeUndefined();
  });

  it('starts anson only after migrate completed successfully', () => {
    const dependsOn = obj(obj(services['anson'])['depends_on']);
    expect(obj(dependsOn['migrate'])['condition']).toBe('service_completed_successfully');
    const migrateDeps = obj(obj(services['migrate'])['depends_on']);
    expect(obj(migrateDeps['postgres'])['condition']).toBe('service_healthy');
  });

  it('has healthchecks on postgres and anson', () => {
    for (const name of ['postgres', 'anson']) {
      const check = obj(obj(services[name])['healthcheck']);
      expect(check['test']).toBeDefined();
    }
  });

  it('puts caddy, whisper and ollama behind their profiles', () => {
    expect(obj(services['caddy'])['profiles']).toEqual(['https']);
    expect(obj(services['whisper'])['profiles']).toEqual(['whisper']);
    expect(obj(services['ollama'])['profiles']).toEqual(['ollama']);
    for (const name of ['postgres', 'migrate', 'anson']) {
      expect(obj(services[name])['profiles']).toBeUndefined();
    }
  });
});

describe('workflows', () => {
  const uses: { file: string; ref: string }[] = [];
  for (const file of workflowFiles) {
    const text = readFileSync(join(WORKFLOWS, file), 'utf8');
    parse(text); // must be valid YAML
    for (const match of text.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)) {
      uses.push({ file, ref: match[1] ?? '' });
    }
  }

  it('finds the workflow files', () => {
    expect(workflowFiles).toEqual(
      expect.arrayContaining([
        'ci.yml',
        'codeql.yml',
        'docker-smoke.yml',
        'release.yml',
        'security.yml',
      ]),
    );
    expect(uses.length).toBeGreaterThan(10);
  });

  it('pins every third-party action to a 40-character commit SHA', () => {
    const unpinned = uses
      .filter(({ ref }) => !ref.startsWith('./') && !ref.startsWith('docker://'))
      .filter(({ ref }) => !/@[0-9a-f]{40}$/.test(ref));
    expect(unpinned).toEqual([]);
  });

  it('builds release images for linux/amd64 and linux/arm64', () => {
    const text = readFileSync(join(WORKFLOWS, 'release.yml'), 'utf8');
    expect(text).toMatch(/platforms:\s*linux\/amd64,linux\/arm64\s*$/m);
  });
});
