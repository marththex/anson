import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(process.cwd(), 'scripts', 'check-prod-deps.mjs');

function run(dir: string): { status: number | null; stderr: string } {
  const result = spawnSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8' });
  return { status: result.status, stderr: result.stderr };
}

describe('check-prod-deps.mjs', () => {
  let root: string;
  const addPackage = (path: string): void => {
    mkdirSync(join(root, 'node_modules', path), { recursive: true });
    writeFileSync(join(root, 'node_modules', path, 'package.json'), '{}');
  };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'prod-deps-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('passes for a server-only tree (similar names are allowed)', () => {
    for (const p of ['fastify', 'pg', '@fastify/cookie', 'reactive-x', 'sharpen', 'd3x']) {
      addPackage(p);
    }
    expect(run(root).status).toBe(0);
  });

  it.each([
    'onnxruntime-node',
    'onnxruntime-web',
    'sharp',
    '@huggingface/transformers',
    'react',
    'react-dom',
    'react-router',
    'd3-scale',
    '@dnd-kit/core',
    '@tanstack/react-query',
    'markdown-it',
    'dompurify',
  ])('fails when %s is installed', (name) => {
    addPackage('fastify');
    addPackage(name);
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(name);
  });

  it('finds a forbidden package nested under another package', () => {
    addPackage('fastify/node_modules/@tanstack/query-core');
    expect(run(root).status).toBe(1);
  });

  it('exits 2 when node_modules is missing', () => {
    expect(run(root).status).toBe(2);
  });
});
