import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  importersOf,
  outboundViolations,
  runtimeImportClosure,
  scanServer,
  sourceFiles,
} from './check-outbound';

describe('outboundViolations', () => {
  it.each([
    ["await fetch('https://x');", 'fetch'],
    ["const g = globalThis.fetch; g('x');", 'fetch'],
    ["globalThis['fetch']('x');", 'fetch'],
    ["const { fetch: f } = globalThis; f('x');", 'fetch'],
    ["const g = fetch; g('x');", 'fetch'],
    ['const re = /^https?:\\/\\//; await fetch(u);', 'fetch'],
    ["import { request } from 'node:https';", 'runtime import of a network module'],
    ["import http from 'http';", 'runtime import of a network module'],
    ["import { fetch } from 'undici';", 'runtime import of a network module'],
    ["import { Agent } from 'undici/lib/agent';", 'runtime import of a network module'],
    ["import axios from 'axios';", 'runtime import of a network module'],
    ["import 'node:http';", 'runtime import of a network module'],
    ["export { request } from 'node:https';", 'runtime import of a network module'],
    ["export * from 'node:http';", 'runtime import of a network module'],
    ["import { spawn } from 'node:child_process';", 'runtime import of a network module'],
    ["const u = require('node-fetch');", 'runtime import of a network module'],
    ["const m = await import('undici');", 'runtime import of a network module'],
    ['const m = await import(name);', 'dynamic import with a non-literal specifier'],
    ["const m = await import('node:' + 'http');", 'dynamic import with a non-literal specifier'],
    ['const r = require(name);', 'require with a non-literal specifier'],
    ["const r = createRequire(url)('node:http');", 'createRequire'],
    ["const c = require('./x');", 'require call'],
    ['https.get(url, cb);', 'network call on http, https, net or tls'],
    ['const s = net.connect(80, host);', 'network call on http, https, net or tls'],
    ["import { connect } from 'node:net';", 'runtime import of net.connect or Socket'],
    ["import { createConnection as cc } from 'net';", 'runtime import of net.connect or Socket'],
    ['const s = new net.Socket();', 'socket or browser-style client'],
    ['const w = new WebSocket(url);', 'socket or browser-style client'],
    // Aliased default and namespace imports of net (P3-05 review).
    [
      "const n = await import('node:net'); n.connect(80, 'h');",
      'net.connect or Socket through an aliased import',
    ],
    [
      "const { connect } = await import('node:net'); connect(80);",
      'net.connect or Socket through an aliased import',
    ],
    [
      "import n from 'node:net'; const { connect } = n; connect(80);",
      'net.connect or Socket through an aliased import',
    ],
    [
      "import * as net from 'node:net'; net['connect'](80);",
      'net.connect or Socket through an aliased import',
    ],
    [
      "await import('node:net').then((n) => n.connect(80));",
      'dynamic import of net that is not bound to a name',
    ],
    [
      "import n from 'node:net'; n.connect(80, 'h');",
      'net.connect or Socket through an aliased import',
    ],
    [
      "import sock from 'net'; sock.createConnection({ port: 1 });",
      'net.connect or Socket through an aliased import',
    ],
    [
      "import * as s from 'node:net'; s.connect(80);",
      'net.connect or Socket through an aliased import',
    ],
    [
      "import * as s from 'node:net'; const c = new s.Socket();",
      'net.connect or Socket through an aliased import',
    ],
    [
      "import n from 'node:net'; const open = n.connect; open(80);",
      'net.connect or Socket through an aliased import',
    ],
    [
      "import n = require('node:net'); n.connect(80);",
      'net.connect or Socket through an aliased import',
    ],
  ])('flags %s', (source, rule) => {
    expect(outboundViolations(source)).toContain(rule);
  });

  it.each([
    "import type { IncomingHttpHeaders } from 'node:http';",
    "import { type Dispatcher } from 'undici';",
    "import { type Dispatcher, type Agent } from 'undici';",
    "export type { Dispatcher } from 'undici';",
    "import { isIP } from 'node:net';",
    "import { type Socket } from 'node:net';",
    "// fetch('x') is only mentioned in a comment\nconst a = 1;",
    '/* import axios from "axios" */ const b = 2;',
    "const text = \"fetch('x') and import axios from 'axios'\";",
    'const re = /fetch\\(/; const prefetch = 1;',
    'const rows = await repo.fetch(id);',
    'class Repo { fetch(id: string) { return id; } }',
    'const o = { fetch: 1 }; o.fetch;',
    "app.inject({ url: '/api/health' });",
    "import { readFileSync } from 'node:fs';",
    // Type positions never run.
    'type Fetch = typeof fetch;',
    'let f: typeof fetch | undefined;',
    'function take(fn: typeof globalThis.fetch): void { void fn; }',
    'interface Deps { fetch: typeof fetch }',
    // A default or namespace import of net used for a helper only.
    "import n from 'node:net'; const ok = n.isIP('127.0.0.1');",
    "import * as s from 'node:net'; const ok = s.isIPv4('127.0.0.1');",
    "import type n from 'node:net'; let c: typeof n.connect | undefined;",
    "import n from 'node:net'; type C = typeof n.connect;",
    "const { isIP } = await import('node:net'); isIP('1.1.1.1');",
    "import n from 'node:net'; const { isIPv6 } = n; isIPv6('::1');",
    "import * as net from 'node:net'; net['isIP']('1.1.1.1');",
    // The name of a local variable is not an import of net.
    'const n = { connect() { return 1; } }; n.connect();',
  ])('does not flag %s', (source) => {
    expect(outboundViolations(source)).toEqual([]);
  });

  it('parses .mts, .cts, .js, .mjs and .jsx by their own kind', () => {
    for (const name of ['a.mts', 'a.cts', 'a.js', 'a.mjs', 'a.cjs', 'a.jsx', 'a.tsx']) {
      expect(outboundViolations("await fetch('x');", name)).toEqual(['fetch']);
    }
    expect(outboundViolations('const el = <div>{x}</div>;', 'a.jsx')).toEqual([]);
  });
});

describe('scanServer and sourceFiles', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'anson-outbound-'));
    mkdirSync(path.join(root, 'src', 'server', 'deep'), { recursive: true });
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const put = (rel: string, text: string): void =>
    writeFileSync(path.join(root, 'src', 'server', rel), text);

  it('lists every script kind except tests and declarations', () => {
    for (const name of ['a.ts', 'b.tsx', 'c.mts', 'd.cts', 'e.js', 'f.mjs', 'g.cjs', 'h.jsx']) {
      put(name, 'export const x = 1;\n');
    }
    put('deep/i.ts', 'export const y = 1;\n');
    put('a.test.ts', "await fetch('x');\n");
    put('b.test.mjs', "await fetch('x');\n");
    put('types.d.ts', 'export {};\n');
    put('notes.md', 'fetch\n');
    expect(sourceFiles(root)).toEqual([
      'src/server/a.ts',
      'src/server/b.tsx',
      'src/server/c.mts',
      'src/server/d.cts',
      'src/server/deep/i.ts',
      'src/server/e.js',
      'src/server/f.mjs',
      'src/server/g.cjs',
      'src/server/h.jsx',
    ]);
  });

  it('reports a violation in each script kind, and nothing for the allow-listed module', () => {
    put('ok.ts', 'export const x = 1;\n');
    put('m.mts', "import n from 'node:net'; n.connect(80);\n");
    put('c.cts', 'export const r = (u: string) => fetch(u);\n');
    put('j.js', "fetch('x');\n");
    put('k.mjs', "import http from 'node:http'; export { http };\n");
    mkdirSync(path.join(root, 'src', 'server', 'providers'), { recursive: true });
    put('providers/http.ts', "export const go = () => fetch('x');\n");
    expect(scanServer(root).map((f) => f.file)).toEqual([
      'src/server/c.cts',
      'src/server/j.js',
      'src/server/k.mjs',
      'src/server/m.mts',
    ]);
  });
});

describe('runtimeImportClosure', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'anson-closure-'));
    mkdirSync(path.join(root, 'src', 'a'), { recursive: true });
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const put = (rel: string, text: string): void => writeFileSync(path.join(root, rel), text);

  it('follows runtime imports and re-exports, with .js specifiers and index files, not types', () => {
    mkdirSync(path.join(root, 'src', 'a', 'dir'));
    put(
      'src/a/entry.ts',
      "import { b } from './b.js';\nexport * from './dir/index.js';\nimport type { T } from './types.js';\nimport { type U } from './types2.js';\nexport { b };\n",
    );
    put('src/a/b.ts', "export { c } from './c.js';\n");
    put('src/a/c.ts', 'export const c = 1;\n');
    put('src/a/dir/index.ts', 'export const d = 1;\n');
    put('src/a/types.ts', 'export type T = 1;\n');
    put('src/a/types2.ts', 'export type U = 1;\n');
    put('src/a/unused.ts', 'export const z = 1;\n');
    expect(runtimeImportClosure(root, 'src/a/entry.ts')).toEqual([
      'src/a/b.ts',
      'src/a/c.ts',
      'src/a/dir/index.ts',
      'src/a/entry.ts',
    ]);
  });

  it('survives an import cycle and an unresolvable specifier', () => {
    put('src/a/x.ts', "import './y.js';\nimport './missing.js';\n");
    put('src/a/y.ts', "import './x.js';\n");
    expect(runtimeImportClosure(root, 'src/a/x.ts')).toEqual(['src/a/x.ts', 'src/a/y.ts']);
  });
});

describe('importersOf', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'anson-importers-'));
    mkdirSync(path.join(root, 'src', 'server', 'providers'), { recursive: true });
    writeFileSync(
      path.join(root, 'src', 'server', 'providers', 'http.ts'),
      'export const x = 1;\n',
    );
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('finds static, type-only, re-export, require and literal dynamic imports, and nothing else', () => {
    const put = (name: string, text: string): void =>
      writeFileSync(path.join(root, 'src', 'server', name), text);
    put('a.ts', "import { x } from './providers/http.js';\n");
    put('b.ts', "import type { x } from './providers/http.js';\n");
    put('c.ts', "export * from './providers/http.js';\n");
    put('d.ts', "export const load = () => import('./providers/http.js');\n");
    put('e.ts', "const m = require('./providers/http');\n");
    put('f.ts', 'import { y } from \'./providers/other.js\';\nconst s = "./providers/http.js";\n');
    expect(importersOf(root, 'src/server/providers/http.ts')).toEqual([
      'src/server/a.ts',
      'src/server/b.ts',
      'src/server/c.ts',
      'src/server/d.ts',
      'src/server/e.ts',
    ]);
  });
});
