/**
 * REQ-PROV-01#2, design 9.1: no vendor name appears in code or defaults. The scan parses every
 * non-test module under `src/` with the TypeScript compiler and looks at identifiers, string and
 * template literals and JSX text (comments are prose and are not scanned) for a short deny-list of
 * vendor and product names. A few places must name one: the Ollama preset (data that fills the
 * form), the one warning text that names its context setting, and header names that the redaction
 * lists treat as non-secret. Each is on the allow-list with its reason; a stale entry fails.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

/** Lower-case names to look for (a substring match on the lower-cased token). */
export const DENIED_VENDOR_NAMES: readonly string[] = [
  'openai',
  'anthropic',
  'azure',
  'openrouter',
  'groq',
  'mistral',
  'gemini',
  'deepseek',
  'fireworks',
  'cohere',
  'perplexity',
  'vllm',
  'lmstudio',
  'lm studio',
  'llamacpp',
  'llama.cpp',
  'ollama',
];

/** `file` to the names it may hold, with why. */
export const VENDOR_ALLOW_LIST: Readonly<
  Record<string, { names: readonly string[]; why: string }>
> = {
  'src/shared/providers.ts': {
    names: ['ollama'],
    why: 'the Ollama preset: data that fills the form, never applied silently (REQ-PROV-01#2)',
  },
  'src/web/features/settings/ProviderForm.tsx': {
    names: ['ollama'],
    why: 'the "Ollama" preset button of the provider form (REQ-PROV-01#2): it fills fields and saves nothing',
  },
  'src/web/features/settings/TierMapping.tsx': {
    names: ['ollama'],
    why: 'the Ollama tier values button and the preset it reads (REQ-PROV-01#2): fills fields only',
  },
  'src/server/providers/probe.ts': {
    names: ['ollama'],
    why: 'the context-probe warning of design 9.7 names the setting to raise (OLLAMA_CONTEXT_LENGTH)',
  },
  'src/server/providers/client.ts': {
    names: ['anthropic', 'openai'],
    why: 'feature-flag header names (anthropic-version, openai-beta) that redaction does not mask',
  },
};

const ROOT = path.resolve(__dirname, '..', '..', '..');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/** The text of every identifier, string, template part and JSX text in a source file. */
export function codeTokens(text: string, fileName: string): string[] {
  const kind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const file = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
  const tokens: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isIdentifier(node) ||
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isJsxText(node)
    ) {
      tokens.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return tokens;
}

/** The denied names found in these tokens (each once, lower case). */
export function vendorNamesIn(tokens: readonly string[]): string[] {
  const found = new Set<string>();
  for (const token of tokens) {
    const lower = token.toLowerCase();
    for (const name of DENIED_VENDOR_NAMES) if (lower.includes(name)) found.add(name);
  }
  return [...found].sort();
}

describe('no vendor name in code', () => {
  const files = sourceFiles(path.join(ROOT, 'src'));
  const found = new Map<string, string[]>();
  for (const file of files) {
    const names = vendorNamesIn(codeTokens(readFileSync(file, 'utf8'), file));
    if (names.length > 0) found.set(path.relative(ROOT, file).split(path.sep).join('/'), names);
  }

  it('scans the source tree', () => {
    expect(files.length).toBeGreaterThan(100);
  });

  it('finds none outside the allow-list', () => {
    const unexpected = [...found.entries()].flatMap(([file, names]) => {
      const allowed = VENDOR_ALLOW_LIST[file]?.names ?? [];
      const extra = names.filter((n) => !allowed.includes(n));
      return extra.length === 0 ? [] : [`${file}: ${extra.join(', ')}`];
    });
    expect(unexpected).toEqual([]);
  });

  it('has no stale allow-list entry', () => {
    for (const [file, entry] of Object.entries(VENDOR_ALLOW_LIST)) {
      expect(entry.why.length).toBeGreaterThan(10);
      for (const name of entry.names)
        expect([file, name, found.get(file)]).toEqual([file, name, expect.arrayContaining([name])]);
    }
  });

  it('sees names in code but not in comments', () => {
    const sample = [
      '// OpenAI is a comment',
      '/* Azure too */',
      "const a = 'groq';",
      'const b = `${x} gemini`;',
      'function mistralCall() {}',
    ].join('\n');
    expect(vendorNamesIn(codeTokens(sample, 'x.ts'))).toEqual(['gemini', 'groq', 'mistral']);
    expect(vendorNamesIn(codeTokens('<p>Use OpenRouter</p>;', 'x.tsx'))).toEqual(['openrouter']);
  });
});
