/**
 * REQ-SEC-07: `src/server/providers/http.ts` is the only module in `src/server` that performs
 * outbound HTTP. The scan parses every non-test module with the TypeScript compiler (so comments,
 * strings and regular expressions are never mistaken for code) and reports a module that: calls or
 * references `fetch` (also through `globalThis`), imports or re-exports an HTTP client library or
 * node's `http`/`https`/`http2`/`tls`/`dgram`/`dns`/`child_process` modules at runtime, uses
 * `require`, `createRequire` or a dynamic `import()` with anything but a literal that is not
 * banned, opens a socket with `net` (named imports, or through a default or namespace import under
 * any name, or `import x = require('net')`), or uses `WebSocket`, `XMLHttpRequest` or
 * `EventSource`. Type-only imports and `typeof fetch` in a type position are fine. It catches
 * accidental additions, not deliberate evasion. Database connections go through `pg` (not HTTP)
 * and are not scanned.
 *
 * `npm run check:outbound` prints the findings and exits 1 when there are any. The Jest tests
 * (`scripts/check-outbound.test.ts`, `src/server/providers/outbound-guard.test.ts`) use the same
 * functions.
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

/** True for `typeof fetch` and `typeof globalThis.fetch` in a type position. */
function inTypeQuery(node: ts.Identifier): boolean {
  let current: ts.Node = node;
  while (ts.isQualifiedName(current.parent)) current = current.parent;
  return ts.isTypeQueryNode(current.parent);
}

/** True when an identifier named `fetch` is a reference to the global (not a property or a declaration name). */
function isFetchReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (inTypeQuery(node)) return false;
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

/** Names a module's default or namespace import of `net` is bound to (`import n from 'node:net'`). */
function netAliases(file: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const statement of file.statements) {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      if (clause === undefined || clause.isTypeOnly) continue;
      if (!NET_MODULES.has(literalText(statement.moduleSpecifier) ?? '')) continue;
      if (clause.name !== undefined) names.add(clause.name.text);
      const named = clause.namedBindings;
      if (named !== undefined && ts.isNamespaceImport(named)) names.add(named.name.text);
    } else if (
      ts.isImportEqualsDeclaration(statement) &&
      !statement.isTypeOnly &&
      ts.isExternalModuleReference(statement.moduleReference) &&
      NET_MODULES.has(literalText(statement.moduleReference.expression) ?? '')
    ) {
      names.add(statement.name.text);
    }
  }
  // `const n = await import('node:net')`: the bound name is an alias too.
  const walk = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      isNetDynamicImport(node.initializer)
    ) {
      names.add(node.name.text);
    }
    ts.forEachChild(node, walk);
  };
  walk(file);
  return names;
}

/** `import('net')` or `await import('node:net')` with a literal specifier. */
function isNetDynamicImport(node: ts.Node): boolean {
  const call = ts.isAwaitExpression(node) ? node.expression : node;
  return (
    ts.isCallExpression(call) &&
    call.expression.kind === ts.SyntaxKind.ImportKeyword &&
    NET_MODULES.has(literalText(call.arguments[0]) ?? '')
  );
}

/** True when a binding pattern takes one of the connecting names out of an object. */
function takesNetCall(pattern: ts.BindingName): boolean {
  return (
    ts.isObjectBindingPattern(pattern) &&
    pattern.elements.some((e) => NET_CALLS.has((e.propertyName ?? e.name).getText()))
  );
}

function scriptKindOf(fileName: string): ts.ScriptKind {
  if (/\.[cm]?tsx?$/.test(fileName))
    return fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return fileName.endsWith('x') ? ts.ScriptKind.JSX : ts.ScriptKind.JS;
}

/** Names of the rules a module's source breaks (empty when it is clean). */
export function outboundViolations(source: string, fileName = 'module.ts'): string[] {
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKindOf(fileName),
  );
  const aliases = netAliases(file);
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
        else if (NET_MODULES.has(specifier) && !isBoundDynamicNet(node)) {
          found.add('dynamic import of net that is not bound to a name');
        }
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
    // `n.connect`, `n.createConnection` and `n.Socket` through an aliased default or namespace
    // import of `net`, called, constructed or only taken by reference (`const c = n.connect`).
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      aliases.has(node.expression.text) &&
      NET_CALLS.has(node.name.text) &&
      !isTypePosition(node)
    ) {
      found.add('net.connect or Socket through an aliased import');
    }
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
      const init = node.initializer;
      const fromNet = (ts.isIdentifier(init) && aliases.has(init.text)) || isNetDynamicImport(init);
      if (fromNet && takesNetCall(node.name)) {
        found.add('net.connect or Socket through an aliased import');
      }
    }
    if (
      ts.isElementAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      aliases.has(node.expression.text) &&
      NET_CALLS.has(literalText(node.argumentExpression) ?? '')
    ) {
      found.add('net.connect or Socket through an aliased import');
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return [...found].sort();
}

/** A literal `import('net')` whose result goes straight into a variable (an alias, checked on use). */
function isBoundDynamicNet(call: ts.CallExpression): boolean {
  const parent = call.parent;
  const holder = ts.isAwaitExpression(parent) ? parent.parent : parent;
  return ts.isVariableDeclaration(holder);
}

/** A property access inside a type (for example `typeof n.connect`) never runs. */
function isTypePosition(node: ts.PropertyAccessExpression): boolean {
  for (let p: ts.Node | undefined = node.parent; p !== undefined; p = p.parent) {
    if (ts.isTypeQueryNode(p)) return true;
    if (ts.isStatement(p)) return false;
  }
  return false;
}

/** Extensions scanned: every script a Node process under `src/server` could load. */
export const SCANNED_EXTENSION = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const TEST_FILE = /\.test\.(?:[cm]?[jt]s|[jt]sx)$/;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;

/** Every non-test script under `dir`, as repository-relative forward-slash paths. */
export function sourceFiles(root: string, dir = path.join('src', 'server')): string[] {
  const files: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(path.join(root, current), { withFileTypes: true })) {
      const rel = path.join(current, entry.name);
      if (entry.isDirectory()) walk(rel);
      else if (
        SCANNED_EXTENSION.test(entry.name) &&
        !TEST_FILE.test(entry.name) &&
        !DECLARATION_FILE.test(entry.name)
      ) {
        files.push(rel.split(path.sep).join('/'));
      }
    }
  };
  walk(dir);
  return files.sort();
}

export interface Finding {
  file: string;
  rules: string[];
}

/** The modules outside the allow-list that go out on the network. */
export function scanServer(root: string): Finding[] {
  return sourceFiles(root)
    .filter((rel) => !(rel in OUTBOUND_ALLOW_LIST))
    .map((rel) => ({
      file: rel,
      rules: outboundViolations(readFileSync(path.join(root, rel), 'utf8'), rel),
    }))
    .filter((f) => f.rules.length > 0);
}

/** Runtime (non type-only) relative imports and re-exports of a module, resolved to `.ts` files. */
function relativeRuntimeImports(root: string, rel: string): string[] {
  const source = readFileSync(path.join(root, rel), 'utf8');
  const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, scriptKindOf(rel));
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = literalText(node.moduleSpecifier);
      if (specifier?.startsWith('.') === true && !isTypeOnlyImport(node)) {
        const target = path.posix.join(path.posix.dirname(rel), specifier.replace(/\.js$/, ''));
        out.push(target);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

/**
 * Every module a runtime import chain from `entry` reaches (the entry included), as
 * repository-relative paths. Type-only imports do not run and are not followed. A specifier that
 * resolves to neither `<x>.ts` nor `<x>/index.ts` is skipped.
 */
export function runtimeImportClosure(root: string, entry: string): string[] {
  const seen = new Set<string>();
  const exists = (rel: string): boolean => {
    try {
      readFileSync(path.join(root, rel));
      return true;
    } catch {
      return false;
    }
  };
  const queue = [entry];
  while (queue.length > 0) {
    const rel = queue.pop() as string;
    if (seen.has(rel)) continue;
    seen.add(rel);
    for (const target of relativeRuntimeImports(root, rel)) {
      const resolved = [`${target}.ts`, `${target}/index.ts`, target].find(exists);
      if (resolved !== undefined) queue.push(resolved);
    }
  }
  return [...seen].sort();
}

/**
 * The modules of `src/server` that import `target` (a repository-relative `.ts` path), by any
 * relative specifier: static imports and re-exports (type-only ones too), `import x = require`,
 * `require('./x')` and `import('./x')` with a literal.
 */
export function importersOf(root: string, target: string): string[] {
  const wanted = target.replace(/\.ts$/, '');
  return sourceFiles(root).filter((rel) => {
    const file = ts.createSourceFile(
      rel,
      readFileSync(path.join(root, rel), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      scriptKindOf(rel),
    );
    let found = false;
    const check = (specifier: string | undefined): void => {
      if (specifier?.startsWith('.') !== true) return;
      const resolved = path.posix.join(path.posix.dirname(rel), specifier.replace(/\.js$/, ''));
      if (resolved === wanted) found = true;
    };
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        check(literalText(node.moduleSpecifier));
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference)
      ) {
        check(literalText(node.moduleReference.expression));
      } else if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
      ) {
        check(literalText(node.arguments[0]));
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    return found;
  });
}

function main(): void {
  const found = scanServer(process.cwd());
  if (found.length === 0) {
    console.log('No outbound network use outside the allow-list.');
    return;
  }
  for (const f of found) console.error(`${f.file}: ${f.rules.join(', ')}`);
  console.error(
    `Outbound network use outside the allow-list (${Object.keys(OUTBOUND_ALLOW_LIST).join(', ')}).`,
  );
  process.exit(1);
}

if (/check-outbound\.[cm]?[jt]s$/.test(process.argv[1] ?? '')) main();
