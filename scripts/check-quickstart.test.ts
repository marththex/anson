import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractQuickstartCommands, validateQuickstart } from './check-quickstart.js';

const README = [
  '# Anson',
  '```',
  'echo outside the markers',
  '```',
  '<!-- quickstart -->',
  'Requirements: Docker.',
  '```',
  '# a comment',
  'cp .env.example .env',
  '',
  'docker compose up -d --wait',
  '```',
  'prose with `docker compose down` inline',
  '<!-- /quickstart -->',
  '```',
  'rm -rf after',
  '```',
].join('\n');

describe('extractQuickstartCommands', () => {
  it('returns only fenced commands between the markers, without comments or blanks', () => {
    expect(extractQuickstartCommands(README)).toEqual([
      'cp .env.example .env',
      'docker compose up -d --wait',
    ]);
  });

  it('throws when the markers are missing', () => {
    expect(() => extractQuickstartCommands('# no markers')).toThrow(/markers/);
  });
});

describe('validateQuickstart', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'quickstart-'));
    writeFileSync(join(root, '.env.example'), 'A=1\n');
    writeFileSync(join(root, 'compose.yaml'), "services:\n  caddy:\n    profiles: ['https']\n");
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { dev: 'x' } }));
    mkdirSync(join(root, 'scripts'));
    writeFileSync(join(root, 'scripts', 'ok.sh'), '');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('accepts commands whose files, profiles and scripts exist', () => {
    const commands = [
      'cp .env.example .env',
      'docker compose --profile https up -d',
      'npm run dev',
      'bash scripts/ok.sh',
    ];
    expect(validateQuickstart(commands, root)).toEqual([]);
  });

  it('reports a missing file, unknown profile, unknown script and unknown command', () => {
    const problems = validateQuickstart(
      [
        'cp nope .env',
        'docker compose --profile bogus up',
        'npm run nothing',
        'bash scripts/x.sh',
        'curl x',
      ],
      root,
    );
    expect(problems).toHaveLength(5);
  });

  it('reports a missing compose file and an empty command list', () => {
    rmSync(join(root, 'compose.yaml'));
    expect(validateQuickstart(['docker compose up -d'], root)[0]).toMatch(/compose.yaml/);
    expect(validateQuickstart([], root)).toHaveLength(1);
  });
});

describe('the repository README quick start', () => {
  it('names only files, profiles and scripts that exist', () => {
    const commands = extractQuickstartCommands(readFileSync('README.md', 'utf8'));
    expect(commands).toContain('docker compose up -d --wait');
    expect(validateQuickstart(commands, process.cwd())).toEqual([]);
  });
});
