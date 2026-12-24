/**
 * REQ-SEC-07: `src/server/providers/http.ts` is the only module in `src/server` that performs
 * outbound HTTP. The scan parses every non-test module with the TypeScript compiler (so comments,
 * strings and regular expressions are never mistaken for code) and fails when another module:
 * calls or references `fetch` (also through `globalThis`), imports or re-exports an HTTP client
 * library or node's `http`/`https`/`http2`/`tls`/`dgram`/`dns`/`child_process` modules at runtime,
 * uses `require`, `createRequire` or a dynamic `import()` with anything but a literal that is not
 * banned, opens a socket with `net`, or uses `WebSocket`, `XMLHttpRequest` or `EventSource`.
 * Type-only imports are fine. It catches accidental additions, not deliberate evasion. Database
 * connections go through `pg` (not HTTP) and are not scanned. P3-30 extends this into the full
 * security test.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

/** Modules allowed to go out on the network, relative to the repository root, with the reason. */
export const OUTBOUND_ALLOW_LIST: Readonly<Record<string, string>> = {
  'src/server/providers/http.ts': 'the provider HTTP client: undici EnvHttpProxyAgent and fetch',
};

const BANNED_MODULES = new Set([
  'http',
  'https',
  'http2',
  'tls',
  'dgram',
  'dns',
  'dns/promises',
  'child_process',
  'worker_threads',
  'undici',
  'node-fetch',
  'cross-fetch',
  'isomorphic-fetch',
  'axios',
  'got',
  'superagent',
  'ky',
  'needle',
  'request',
  'ws',
  'nodemailer',
]);

/** `node:http`, `undici/lib/x` and `http` all name a banned module. */
function isBannedModule(specifier: string): boolean {
  const bare = specifier.replace(/^node:/, '');
  const root = bare.startsWith('@') ? bare.split('/').slice(0, 2).join('/') : bare.split('/')[0];
  return BANNED_MODULES.has(bare) || (root !== undefined && BANNED_MODULES.has(root));
}

const NET_MODULES = new Set(['net', 'node:net']);
const NET_CALLS = new Set(['connect', 'createConnection', 'Socket']);
const NETWORK_NAMESPACES = new Set(['http', 'https', 'http2', 'net', 'tls']);
const NETWORK_CALLS = new Set(['request', 'get', 'connect', 'createConnection']);
const BROWSER_CLIENTS = new Set(['WebSocket', 'XMLHttpRequest', 'EventSource']);
const GLOBAL_OBJECTS = new Set(['globalThis', 'global', 'self', 'window']);

function isTypeOnlyImport(node: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  if (ts.isExportDeclaration(node)) {
    if (node.isTypeOnly) return true;
    const clause = node.exportClause;
    return (
      clause !== undefined &&
      ts.isNamedExports(clause) &&
      clause.elements.length > 0 &&
      clause.elements.every((e) => e.isTypeOnly)
    );
  }
  const clause = node.importClause;
  if (clause === undefined) return false; // `import 'x'` runs the module.
  if (clause.isTypeOnly) return true;
  const named = clause.namedBindings;
  return (
    clause.name === undefined &&
    named !== undefined &&
    ts.isNamedImports(named) &&
    named.elements.length > 0 &&
    named.elements.every((e) => e.isTypeOnly)
  );
}

function literalText(node: ts.Node | undefined): string | undefined {
  return node !== undefined &&
    (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    ? node.text
    : undefined;
}

/** True when an identifier named `fetch` is a reference to the global (not a property or a declaration name). */
function isFetchReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
    return ts.isIdentifier(parent.expression) && GLOBAL_OBJECTS.has(parent.expression.text);
  }
  if (
    (ts.isPropertyAssignment(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isImportSpecifier(parent) ||
      ts.isExportSpecifier(parent)) &&
    parent.name === node
  ) {
    return false;
  }
  if (ts.isBindingElement(parent)) return parent.propertyName === node || parent.name === node;
  return true;
}

/** Names of the rules a module's source breaks (empty when it is clean). */
export function outboundViolations(source: string, fileName = 'module.ts'): string[] {
  const kind = fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
  const found = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = literalText(node.moduleSpecifier);
      if (specifier !== undefined && !isTypeOnlyImport(node)) {
        if (isBannedModule(specifier)) found.add('runtime import of a network module');
        if (NET_MODULES.has(specifier) && ts.isImportDeclaration(node)) {
          const named = node.importClause?.namedBindings;
          if (
            named !== undefined &&
            ts.isNamedImports(named) &&
            named.elements.some(
              (e) => !e.isTypeOnly && NET_CALLS.has((e.propertyName ?? e.name).text),
            )
          ) {
            found.add('runtime import of net.connect or Socket');
          }
        }
      }
    } else if (ts.isImportEqualsDeclaration(node)) {
      if (ts.isExternalModuleReference(node.moduleReference) && !node.isTypeOnly) {
        const specifier = literalText(node.moduleReference.expression);
        if (specifier === undefined || isBannedModule(specifier)) {
          found.add('import = require of a network module');
        }
      }
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword) {
        const specifier = literalText(node.arguments[0]);
        if (specifier === undefined) found.add('dynamic import with a non-literal specifier');
        else if (isBannedModule(specifier)) found.add('runtime import of a network module');
      } else if (ts.isIdentifier(callee) && callee.text === 'require') {
        const specifier = literalText(node.arguments[0]);
        if (specifier === undefined) found.add('require with a non-literal specifier');
        else if (isBannedModule(specifier)) found.add('runtime import of a network module');
        else found.add('require call');
      } else if (ts.isIdentifier(callee) && callee.text === 'createRequire') {
        found.add('createRequire');
      } else if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        NETWORK_NAMESPACES.has(callee.expression.text) &&
        NETWORK_CALLS.has(callee.name.text)
      ) {
        found.add('network call on http, https, net or tls');
      }
    } else if (ts.isNewExpression(node)) {
      const target = node.expression;
      if (
        ts.isIdentifier(target) &&
        (BROWSER_CLIENTS.has(target.text) || target.text === 'Socket')
      ) {
        found.add('socket or browser-style client');
      }
      if (
        ts.isPropertyAccessExpression(target) &&
        ts.isIdentifier(target.expression) &&
        NETWORK_NAMESPACES.has(target.expression.text) &&
        target.name.text === 'Socket'
      ) {
        found.add('socket or browser-style client');
      }
    } else if (ts.isIdentifier(node) && node.text === 'fetch' && isFetchReference(node)) {
      found.add('fetch');
    } else if (
      ts.isElementAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      GLOBAL_OBJECTS.has(node.expression.text) &&
      literalText(node.argumentExpression) === 'fetch'
    ) {
      found.add('fetch');
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return [...found].sort();
}

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(full));
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) files.push(full);
  }
  return files;
}

describe('outbound HTTP guard (REQ-SEC-07)', () => {
  const root = process.cwd();
  const files = sourceFiles(path.join(root, 'src', 'server')).map((f) => ({
    rel: path.relative(root, f).split(path.sep).join('/'),
    source: readFileSync(f, 'utf8'),
  }));

  it('scans the server sources', () => {
    expect(files.length).toBeGreaterThan(30);
    expect(files.map((f) => f.rel)).toContain('src/server/providers/http.ts');
  });

  it('finds no outbound HTTP outside the allow-list', () => {
    const found = files
      .filter((f) => !(f.rel in OUTBOUND_ALLOW_LIST))
      .map((f) => ({ file: f.rel, rules: outboundViolations(f.source, f.rel) }))
      .filter((f) => f.rules.length > 0);
    expect(found).toEqual([]);
  });

  it('keeps every allow-list entry real and in use', () => {
    for (const rel of Object.keys(OUTBOUND_ALLOW_LIST)) {
      const file = files.find((f) => f.rel === rel);
      expect(file).toBeDefined();
      // An entry that no longer goes out would only widen the hole.
      expect(outboundViolations(file?.source ?? '', rel).length).toBeGreaterThan(0);
    }
  });
});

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
  ])('does not flag %s', (source) => {
    expect(outboundViolations(source)).toEqual([]);
  });
});
