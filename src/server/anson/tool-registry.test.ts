import { z } from 'zod';
import type { ToolSpec } from './run-types.js';
import {
  createToolRegistry,
  emptyToolRegistry,
  parametersOf,
  sanitizeArguments,
} from './tool-registry.js';

const spec = (name: string, over: Partial<ToolSpec> = {}): ToolSpec => ({
  name,
  description: `the ${name} tool`,
  schema: z.object({ topic: z.string() }).strict(),
  handler: () => Promise.resolve({ content: '{}' }),
  ...over,
});

describe('createToolRegistry', () => {
  it('looks tools up by name and describes them in the order asked, skipping unknown names', () => {
    const registry = createToolRegistry([spec('read_note'), spec('add_comment')]);
    expect(registry.get('read_note')?.name).toBe('read_note');
    expect(registry.get('nope')).toBeUndefined();
    expect(
      registry.definitions(['add_comment', 'missing', 'read_note']).map((d) => d.name),
    ).toEqual(['add_comment', 'read_note']);
  });

  it('derives the JSON schema from the Zod schema, without a $schema key, unless one is given', () => {
    const registry = createToolRegistry([
      spec('read_note'),
      spec('own', { parameters: { type: 'object', properties: {} } }),
    ]);
    const [derived, own] = registry.definitions(['read_note', 'own']);
    expect(derived?.parameters).toMatchObject({
      type: 'object',
      properties: { topic: { type: 'string' } },
      required: ['topic'],
    });
    expect(derived?.parameters).not.toHaveProperty('$schema');
    expect(own?.parameters).toEqual({ type: 'object', properties: {} });
    expect(parametersOf(z.object({}))).not.toHaveProperty('$schema');
  });

  it('throws for a duplicate or badly named tool, which is a bug of the registering code', () => {
    expect(() => createToolRegistry([spec('a_tool'), spec('a_tool')])).toThrow('Duplicate');
    for (const bad of ['', 'Upper', '1st', 'has space', 'x'.repeat(65)]) {
      expect(() => createToolRegistry([spec(bad)])).toThrow('Invalid tool name');
    }
  });

  it('has an empty registry', () => {
    expect(emptyToolRegistry.get('anything')).toBeUndefined();
    expect(emptyToolRegistry.definitions(['anything'])).toEqual([]);
  });
});

describe('sanitizeArguments', () => {
  it('drops own __proto__, constructor and prototype keys at every depth', () => {
    const parsed = JSON.parse(
      '{"a":1,"__proto__":{"x":1},"constructor":{"y":2},"n":{"prototype":1,"__proto__":{},"k":[{"constructor":1,"v":2}]}}',
    ) as unknown;
    expect(sanitizeArguments(parsed)).toEqual({ a: 1, n: { k: [{ v: 2 }] } });
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });

  it('returns a copy, leaving the input alone, and keeps scalars and arrays', () => {
    const input = { list: [1, 'two', null, { z: true }] };
    const out = sanitizeArguments(input);
    expect(out).toEqual(input);
    expect(out).not.toBe(input);
    expect(sanitizeArguments('text')).toBe('text');
    expect(sanitizeArguments(null)).toBeNull();
    expect(sanitizeArguments(3)).toBe(3);
  });

  it('refuses nesting deeper than 64 levels', () => {
    let deep: unknown = { leaf: true };
    for (let i = 0; i < 70; i++) deep = { next: deep };
    expect(sanitizeArguments(deep)).toBeUndefined();
    let list: unknown = [1];
    for (let i = 0; i < 70; i++) list = [list];
    expect(sanitizeArguments(list)).toBeUndefined();
    let ok: unknown = { leaf: true };
    for (let i = 0; i < 50; i++) ok = { next: ok };
    expect(sanitizeArguments(ok)).toBeDefined();
  });
});

describe('createToolRegistry and strict arguments', () => {
  it('accepts a strict object and refuses every other kind of schema', () => {
    expect(() => createToolRegistry([spec('strict_one')])).not.toThrow();
    expect(() =>
      createToolRegistry([spec('loose', { schema: z.object({ topic: z.string() }) })]),
    ).toThrow('strict Zod object');
    expect(() =>
      createToolRegistry([spec('pass', { schema: z.object({}).passthrough() })]),
    ).toThrow('strict Zod object');
    expect(() =>
      createToolRegistry([spec('catch', { schema: z.object({}).catchall(z.string()) })]),
    ).toThrow('strict Zod object');
    expect(() => createToolRegistry([spec('text', { schema: z.string() })])).toThrow(
      'strict Zod object',
    );
    expect(() =>
      createToolRegistry([spec('union', { schema: z.union([z.object({}).strict(), z.string()]) })]),
    ).toThrow('strict Zod object');
  });

  it('gives the model feedback on a made-up argument once the schema is strict', () => {
    const tool = spec('strict_two');
    createToolRegistry([tool]);
    expect(tool.schema.safeParse({ topic: 'x', extra: 1 }).success).toBe(false);
  });
});
