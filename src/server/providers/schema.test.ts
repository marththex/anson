import { z } from 'zod';
import {
  SCHEMA_CONTENT_CUES,
  SCHEMA_MENTIONS,
  SCHEMA_PARAMETER_CUES,
  assertSchemaName,
  normalizeStrictReply,
  parseStrictReply,
  schemaPromptBlock,
  toStrictSchema,
} from './schema.js';

type Json = Record<string, unknown>;

/** Every object node of a schema, wherever it sits (properties, items, anyOf branches, $defs). */
function objectNodes(node: unknown, found: Json[] = []): Json[] {
  if (Array.isArray(node)) {
    for (const entry of node) objectNodes(entry, found);
  } else if (typeof node === 'object' && node !== null) {
    const record = node as Json;
    if (record.type === 'object' || record.properties !== undefined) found.push(record);
    for (const value of Object.values(record)) objectNodes(value, found);
  }
  return found;
}

/** Every key used anywhere in a schema, as a keyword (property names are not keywords). */
function keywords(node: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(node)) {
    for (const entry of node) keywords(entry, found);
  } else if (typeof node === 'object' && node !== null) {
    const record = node as Json;
    for (const [key, value] of Object.entries(record)) {
      if (key === 'properties' || key === '$defs') {
        found.add(key);
        for (const child of Object.values(value as Json)) keywords(child, found);
      } else {
        found.add(key);
        keywords(value, found);
      }
    }
  }
  return found;
}

describe('toStrictSchema', () => {
  const ItemOut = z.object({
    title: z.string().min(1).max(120),
    count: z.number().int().min(0).max(1000).default(3),
    note: z.string().optional(),
    parentKey: z
      .string()
      .regex(/^[A-Z]+-\d+$/)
      .optional(),
    kind: z.enum(['story', 'task']).default('story'),
    assignee: z.string().nullable(),
    owner: z.union([z.string(), z.number()]).optional(),
    due: z.iso.datetime().optional(),
    email: z.email().optional(),
  });

  it('lists every property as required and closes every object', () => {
    const strict = toStrictSchema(ItemOut);
    expect(strict.type).toBe('object');
    expect(strict.additionalProperties).toBe(false);
    expect(strict.required).toEqual([
      'title',
      'count',
      'note',
      'parentKey',
      'kind',
      'assignee',
      'owner',
      'due',
      'email',
    ]);
    expect(Object.keys(strict.properties as Json)).toEqual(strict.required);
  });

  it('makes optional properties nullable with type [T, "null"]', () => {
    const properties = toStrictSchema(ItemOut).properties as Record<string, Json>;
    expect(properties.note).toEqual({ type: ['string', 'null'] });
    expect(properties.parentKey).toEqual({ type: ['string', 'null'] });
    // Already nullable: left as Zod wrote it.
    expect(properties.assignee).toEqual({ type: ['string', 'null'] });
    // A union of primitives is a type list: null joins it.
    expect(properties.owner).toEqual({ type: ['string', 'number', 'null'] });
    // A required string stays a plain string.
    expect(properties.title).toEqual({ type: 'string' });
  });

  it('makes defaulted properties nullable, and an enum lists null as a value', () => {
    const properties = toStrictSchema(ItemOut).properties as Record<string, Json>;
    expect(properties.count).toEqual({ type: ['integer', 'null'] });
    expect(properties.kind).toEqual({
      type: ['string', 'null'],
      enum: ['story', 'task', null],
    });
  });

  it('strips default, length, range, pattern and unsupported formats; keeps the allowed formats', () => {
    const strict = toStrictSchema(ItemOut);
    const used = keywords(strict);
    for (const banned of [
      'default',
      'minLength',
      'maxLength',
      'minimum',
      'maximum',
      'pattern',
      '$schema',
    ]) {
      expect(used.has(banned)).toBe(false);
    }
    const properties = strict.properties as Record<string, Json>;
    expect(properties.email).toEqual({ type: ['string', 'null'] });
    expect(properties.due).toEqual({ type: ['string', 'null'], format: 'date-time' });
  });

  it('wraps an optional object or array in anyOf with null, keeping the description outside', () => {
    const Schema = z.object({
      meta: z.object({ a: z.string(), b: z.number().optional() }).describe('Extra data').optional(),
      tags: z.array(z.string()).optional(),
    });
    const properties = toStrictSchema(Schema).properties as Record<string, Json>;
    expect(properties.meta).toEqual({
      description: 'Extra data',
      anyOf: [
        {
          type: 'object',
          properties: { a: { type: 'string' }, b: { type: ['number', 'null'] } },
          required: ['a', 'b'],
          additionalProperties: false,
        },
        { type: 'null' },
      ],
    });
    expect(properties.tags).toEqual({
      anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }],
    });
  });

  it('closes objects nested in objects, in arrays and in unions', () => {
    const Schema = z.object({
      inner: z.object({ deep: z.object({ x: z.string() }) }),
      rows: z.array(z.object({ id: z.string(), extra: z.string().optional() })),
      shape: z.union([
        z.object({ kind: z.literal('a'), a: z.string() }),
        z.object({ kind: z.literal('b') }),
      ]),
      tagged: z.discriminatedUnion('t', [
        z.object({ t: z.literal('x'), v: z.string().optional() }),
        z.object({ t: z.literal('y') }),
      ]),
    });
    const strict = toStrictSchema(Schema);
    const objects = objectNodes(strict);
    expect(objects).toHaveLength(8);
    for (const node of objects) {
      expect(node.additionalProperties).toBe(false);
      expect(node.required).toEqual(Object.keys(node.properties as Json));
    }
    const properties = strict.properties as Record<string, Json>;
    // A discriminated union (oneOf in Zod's output) becomes anyOf, which strict providers take.
    expect(properties.tagged?.anyOf).toHaveLength(2);
    expect(JSON.stringify(strict)).not.toContain('oneOf');
  });

  it('adds null to a union that is optional, as one more branch', () => {
    const Schema = z.object({
      pick: z.union([z.object({ a: z.string() }), z.object({ b: z.string() })]).optional(),
    });
    const pick = (toStrictSchema(Schema).properties as Record<string, Json>).pick as Json;
    expect(pick.anyOf).toHaveLength(3);
    expect((pick.anyOf as Json[])[2]).toEqual({ type: 'null' });
  });

  it('keeps enum, const and array items', () => {
    const Schema = z.object({
      level: z.enum(['low', 'high']),
      fixed: z.literal('v1'),
      list: z
        .array(z.enum(['a', 'b']))
        .min(1)
        .max(3),
    });
    const properties = toStrictSchema(Schema).properties as Record<string, Json>;
    expect(properties.level).toEqual({ type: 'string', enum: ['low', 'high'] });
    expect(properties.fixed).toEqual({ type: 'string', const: 'v1' });
    expect(properties.list).toEqual({
      type: 'array',
      items: { type: 'string', enum: ['a', 'b'] },
    });
  });

  it('keeps descriptions', () => {
    const Schema = z.object({ title: z.string().describe('A short title') });
    expect(toStrictSchema(Schema).properties).toEqual({
      title: { type: 'string', description: 'A short title' },
    });
  });

  it('handles a recursive schema through $ref and $defs', () => {
    interface Node {
      name: string;
      note?: string | undefined;
      children?: Node[] | undefined;
    }
    const NodeSchema: z.ZodType<Node> = z.object({
      name: z.string(),
      note: z.string().optional(),
      get children() {
        return z.array(NodeSchema).optional();
      },
    });
    const strict = toStrictSchema(NodeSchema);
    const properties = strict.properties as Record<string, Json>;
    expect(strict.required).toEqual(['name', 'note', 'children']);
    expect(properties.children).toEqual({
      anyOf: [{ type: 'array', items: { $ref: '#' } }, { type: 'null' }],
    });
    expect(objectNodes(strict).every((n) => n.additionalProperties === false)).toBe(true);
    const parsed = parseStrictReply(NodeSchema, {
      name: 'root',
      note: '',
      children: [{ name: 'leaf', note: null, children: null }],
    });
    expect(parsed).toMatchObject({
      success: true,
      data: { name: 'root', children: [{ name: 'leaf' }] },
    });
  });

  it('converts definitions that Zod emits as $defs, and reads replies through $ref', () => {
    const Shared = z.object({ q: z.string().optional() }).meta({ id: 'shared' });
    const Schema = z.object({ a: Shared, b: Shared.optional() });
    const strict = toStrictSchema(Schema);
    const properties = strict.properties as Record<string, Json>;
    expect(properties.a).toEqual({ $ref: '#/$defs/shared' });
    expect(properties.b).toEqual({ anyOf: [{ $ref: '#/$defs/shared' }, { type: 'null' }] });
    expect((strict.$defs as Record<string, Json>).shared).toEqual({
      type: 'object',
      properties: { q: { type: ['string', 'null'] } },
      required: ['q'],
      additionalProperties: false,
    });
    expect(parseStrictReply(Schema, { a: { q: null }, b: { q: '' } }).data).toEqual({
      a: {},
      b: {},
    });
    expect(parseStrictReply(Schema, { a: { q: 'x' }, b: null }).data).toEqual({ a: { q: 'x' } });
  });

  it('refuses shapes a strict schema cannot express', () => {
    expect(() => toStrictSchema(z.object({ r: z.record(z.string(), z.string()) }))).toThrow(
      /record/,
    );
    expect(() => toStrictSchema(z.object({ t: z.tuple([z.string(), z.number()]) }))).toThrow(
      /tuple/,
    );
    expect(() => toStrictSchema(z.string())).toThrow(/root/);
    expect(() =>
      toStrictSchema(z.union([z.object({ a: z.string() }), z.object({ b: z.string() })])),
    ).toThrow(/root/);
  });

  it('refuses untyped values: z.unknown and z.any give a node strict providers reject', () => {
    expect(() => toStrictSchema(z.object({ x: z.unknown() }))).toThrow(/untyped/);
    expect(() => toStrictSchema(z.object({ x: z.any().optional() }))).toThrow(/untyped/);
    expect(() => toStrictSchema(z.object({ list: z.array(z.unknown()) }))).toThrow(/untyped/);
  });

  it('is built once per schema', () => {
    expect(toStrictSchema(ItemOut)).toBe(toStrictSchema(ItemOut));
  });

  it('is plain JSON a provider can receive', () => {
    const strict = toStrictSchema(ItemOut);
    expect(JSON.parse(JSON.stringify(strict))).toEqual(strict);
  });
});

describe('reading a strict-schema reply', () => {
  const Schema = z.object({
    title: z.string().min(1),
    count: z.number().int().default(3),
    note: z.string().optional(),
    parentKey: z
      .string()
      .regex(/^[A-Z]+-\d+$/)
      .optional(),
    kind: z.enum(['story', 'task']).default('story'),
    maybe: z.string().nullable().optional(),
    child: z.object({ label: z.string().optional(), size: z.number().default(1) }).optional(),
    rows: z.array(z.object({ id: z.string(), tag: z.string().optional() })),
  });

  it('treats null as absent for optional and defaulted properties, so defaults apply', () => {
    const parsed = parseStrictReply(Schema, {
      title: 'T',
      count: null,
      note: null,
      parentKey: null,
      kind: null,
      maybe: null,
      child: null,
      rows: [],
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ title: 'T', count: 3, kind: 'story', maybe: null, rows: [] });
  });

  it('treats "" as absent for optional id-like and enum fields (Ollama sends "" for null)', () => {
    const parsed = parseStrictReply(Schema, {
      title: 'T',
      count: 2,
      note: '',
      parentKey: '',
      kind: '',
      maybe: '',
      child: '',
      rows: [],
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ title: 'T', count: 2, kind: 'story', rows: [] });
  });

  it('without the normalisation the same replies fail Zod, which is why it exists', () => {
    expect(Schema.safeParse({ title: 'T', parentKey: '', kind: '', rows: [] }).success).toBe(false);
  });

  it('normalises nested objects and the objects of an array', () => {
    const parsed = parseStrictReply(Schema, {
      title: 'T',
      count: 1,
      note: null,
      parentKey: null,
      kind: 'task',
      maybe: null,
      child: { label: null, size: null },
      rows: [
        { id: 'a', tag: null },
        { id: 'b', tag: '' },
        { id: 'c', tag: 'x' },
      ],
    });
    expect(parsed.data).toEqual({
      title: 'T',
      count: 1,
      kind: 'task',
      maybe: null,
      child: { size: 1 },
      rows: [{ id: 'a' }, { id: 'b' }, { id: 'c', tag: 'x' }],
    });
  });

  it('leaves a required field alone: a null or "" there is still an error', () => {
    expect(parseStrictReply(Schema, { title: null, rows: [] }).success).toBe(false);
    expect(parseStrictReply(Schema, { title: 'T', rows: [{ id: null }] }).success).toBe(false);
    // "" is a real value for a required string: the schema (min 1 here) decides, not us.
    expect(parseStrictReply(Schema, { title: '', rows: [] }).success).toBe(false);
  });

  it('keeps a null the schema itself allows on an optional field', () => {
    const parsed = parseStrictReply(z.object({ who: z.string().nullable().optional() }), {
      who: null,
    });
    expect(parsed.data).toEqual({ who: null });
  });

  it('still rejects a value that does not fit the original schema', () => {
    expect(parseStrictReply(Schema, { title: 'T', parentKey: 'bad', rows: [] }).success).toBe(
      false,
    );
    expect(parseStrictReply(Schema, { title: 'T', kind: 'epic', rows: [] }).success).toBe(false);
  });

  it('picks the union branch by its constant, then normalises inside it', () => {
    const Union = z.object({
      step: z.discriminatedUnion('type', [
        z.object({ type: z.literal('move'), to: z.string(), note: z.string().optional() }),
        z.object({ type: z.literal('assign'), who: z.string().optional() }),
      ]),
    });
    const moved = parseStrictReply(Union, { step: { type: 'move', to: 'Done', note: null } });
    expect(moved.data).toEqual({ step: { type: 'move', to: 'Done' } });
    const assigned = parseStrictReply(Union, { step: { type: 'assign', who: '' } });
    expect(assigned.data).toEqual({ step: { type: 'assign' } });
  });

  it('normalises inside an optional union that was made nullable', () => {
    const Union = z.object({
      pick: z
        .union([z.strictObject({ a: z.string().optional() }), z.strictObject({ b: z.string() })])
        .optional(),
    });
    expect(parseStrictReply(Union, { pick: null }).data).toEqual({});
    expect(parseStrictReply(Union, { pick: { a: null } }).data).toEqual({ pick: {} });
    expect(parseStrictReply(Union, { pick: { b: 'x' } }).data).toEqual({ pick: { b: 'x' } });
  });

  it('never lets a model-chosen key change a prototype', () => {
    const Plain = z.object({
      title: z.string(),
      child: z.object({ n: z.number().optional() }).optional(),
    });
    const reply = JSON.parse(
      '{"title":"T","__proto__":{"polluted":1},"child":{"__proto__":{"polluted":2},"n":null}}',
    ) as unknown;
    const normalised = normalizeStrictReply(Plain, reply) as Record<string, unknown>;
    expect(Object.getPrototypeOf(normalised)).toBe(Object.prototype);
    expect((normalised as { polluted?: unknown }).polluted).toBeUndefined();
    const child = normalised.child as Record<string, unknown>;
    expect(Object.getPrototypeOf(child)).toBe(Object.prototype);
    expect((child as { polluted?: unknown }).polluted).toBeUndefined();
    const parsed = parseStrictReply(Plain, reply);
    expect(parsed.success).toBe(true);
    expect((parsed.data as { polluted?: unknown }).polluted).toBeUndefined();
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });

  it('never reads an inherited key as a property of the schema', () => {
    const Strict = z.strictObject({ title: z.string(), note: z.string().optional() });
    // `constructor` and `toString` are not properties of the schema: they stay in the reply, with
    // their values, so a strict Zod schema sees them as the unknown keys they are.
    const reply = JSON.parse(
      '{"title":"T","note":null,"constructor":"","toString":null}',
    ) as unknown;
    expect(normalizeStrictReply(Strict, reply)).toEqual({
      title: 'T',
      constructor: '',
      toString: null,
    });
    expect(parseStrictReply(Strict, reply).success).toBe(false);
    // Inside a union the branch is picked on the schema's own keys only.
    const Union = z.object({
      pick: z.union([
        z.strictObject({ a: z.string().optional() }),
        z.strictObject({ b: z.string() }),
      ]),
    });
    expect(parseStrictReply(Union, { pick: { b: 'x' } }).success).toBe(true);
    expect(normalizeStrictReply(Union, JSON.parse('{"pick":{"toString":"","b":"x"}}'))).toEqual({
      pick: { toString: '', b: 'x' },
    });
  });

  it('keeps values it does not understand, for Zod to judge, and does not recurse for ever', () => {
    expect(normalizeStrictReply(Schema, 'not an object')).toBe('not an object');
    expect(normalizeStrictReply(Schema, { title: 'T', unknown: null })).toEqual({
      title: 'T',
      unknown: null,
    });
    interface Deep {
      next?: Deep | undefined;
    }
    const DeepSchema: z.ZodType<Deep> = z.object({
      get next() {
        return DeepSchema.optional();
      },
    });
    let value: Json = { next: null };
    for (let i = 0; i < 500; i++) value = { next: value };
    expect(() => normalizeStrictReply(DeepSchema, value)).not.toThrow();
  });
});

describe('the prompt-only block and the schema mentions', () => {
  it('accepts the names providers accept and throws for any other', () => {
    for (const good of ['out', 'item_draft', 'a-b_C9', 'x'.repeat(64)]) {
      expect(() => assertSchemaName(good)).not.toThrow();
    }
    for (const bad of ['', 'has space', 'dot.name', 'x'.repeat(65), 'naïve']) {
      expect(() => assertSchemaName(bad)).toThrow(/schema name/);
      expect(() => schemaPromptBlock(bad, {})).toThrow(/schema name/);
    }
  });

  it('keeps the cue lists lower case and apart from the mentions of the effort field', () => {
    for (const word of [...SCHEMA_MENTIONS, ...SCHEMA_PARAMETER_CUES, ...SCHEMA_CONTENT_CUES]) {
      expect(word).toBe(word.toLowerCase());
      expect(word).not.toContain('reasoning');
    }
  });

  it('states the format and carries the schema as JSON', () => {
    const schema = toStrictSchema(z.object({ title: z.string() }));
    const block = schemaPromptBlock('item_draft', schema);
    expect(block).toContain('OUTPUT FORMAT');
    expect(block).toContain('"item_draft"');
    expect(block).toContain('no Markdown');
    expect(block).toContain(JSON.stringify(schema));
  });

  it('names the schema field, not tool or generic wording', () => {
    expect(SCHEMA_MENTIONS).toEqual(expect.arrayContaining(['response_format', 'json_schema']));
    for (const generic of ['schema', 'json schema', 'strict', 'format']) {
      expect(SCHEMA_MENTIONS).not.toContain(generic);
    }
  });
});
