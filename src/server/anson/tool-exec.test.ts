import { z } from 'zod';
import type { CanonicalToolCall } from '../providers/types.js';
import { execTool } from './tool-exec.js';
import type { ToolContext, ToolOutcome, ToolSpec } from './run-types.js';
import { createToolRegistry, fixedToolAccess } from './tool-registry.js';

const ctx = {} as ToolContext;
const schema = z.object({ topic: z.string() }).strict();

function run(
  call: Partial<CanonicalToolCall> & { arguments: unknown },
  handler: ToolSpec['handler'] = () => Promise.resolve({ content: '{"ok":true}' }),
  logError?: (e: unknown) => void,
) {
  const spec: ToolSpec = { name: 'read_note', description: 'd', schema, handler };
  return execTool({
    call: { id: 'c1', name: 'read_note', ...call },
    registry: createToolRegistry([spec]),
    access: fixedToolAccess(['read_note']),
    ctx,
    ...(logError === undefined ? {} : { logError }),
  });
}

describe('execTool', () => {
  it('runs a handler with validated arguments and reports its outcome', async () => {
    const seen: unknown[] = [];
    const out = await run({ arguments: { topic: 'x' } }, (args) => {
      seen.push(args);
      const outcome: ToolOutcome = {
        content: '{"n":1}',
        wrote: 2,
        proposalId: 'prop-1',
        summary: 'did it',
      };
      return Promise.resolve(outcome);
    });
    expect(seen).toEqual([{ topic: 'x' }]);
    expect(out).toEqual({
      content: '{"n":1}',
      status: 'done',
      summary: 'did it',
      invalidArguments: false,
      wrote: 2,
      proposalId: 'prop-1',
      truncated: false,
    });
  });

  it('reports a handler error as an error result and defaults the summary', async () => {
    const out = await run({ arguments: { topic: 'x' } }, () =>
      Promise.resolve({ content: '{"error":"nope"}', isError: true, wrote: -4 }),
    );
    expect(out).toMatchObject({
      status: 'error',
      summary: 'error',
      wrote: 0,
      invalidArguments: false,
    });
    expect(out.proposalId).toBeUndefined();
  });

  it('sends back the fields of arguments that do not validate', async () => {
    const out = await run({ arguments: { topic: 4 } });
    expect(out).toMatchObject({ status: 'error', invalidArguments: true, wrote: 0 });
    expect(JSON.parse(out.content)).toMatchObject({
      error: 'validation_failed',
      fields: [{ path: 'topic' }],
    });
  });

  it('refuses arguments that are text, an array or too deep, as invalid', async () => {
    for (const bad of ['{not json', [1, 2], 5, null]) {
      const out = await run({ arguments: bad });
      expect([bad, out.invalidArguments]).toEqual([bad, true]);
    }
    let deep: unknown = { x: 1 };
    for (let i = 0; i < 70; i++) deep = { next: deep };
    expect((await run({ arguments: deep })).invalidArguments).toBe(true);
  });

  it('drops hostile keys before the schema sees the arguments', async () => {
    const hostile = JSON.parse('{"topic":"x","__proto__":{"p":1},"constructor":{}}') as unknown;
    const out = await run({ arguments: hostile });
    expect(out).toMatchObject({ status: 'done', invalidArguments: false });
  });

  it('says a tool that is not registered, or not allowed to this task, does not exist', async () => {
    const spec: ToolSpec = {
      name: 'read_note',
      description: 'd',
      schema,
      handler: () => Promise.resolve({ content: '{}' }),
    };
    const registry = createToolRegistry([spec]);
    const call = { id: 'c', name: 'read_note', arguments: { topic: 'x' } };
    const notAllowed = await execTool({ call, registry, access: fixedToolAccess([]), ctx });
    expect(JSON.parse(notAllowed.content)).toMatchObject({ error: 'unknown_tool' });
    expect(notAllowed.invalidArguments).toBe(false);
    const unknown = await execTool({
      call: { ...call, name: 'other' },
      registry,
      access: fixedToolAccess(['other']),
      ctx,
    });
    expect(JSON.parse(unknown.content)).toMatchObject({ error: 'unknown_tool' });
  });

  it('turns a throwing handler into a generic error and hands the exception to logError only', async () => {
    const logged: unknown[] = [];
    const out = await run(
      { arguments: { topic: 'x' } },
      () => Promise.reject(new Error('SECRET internals')),
      (e) => logged.push(e),
    );
    expect(out.content).not.toContain('SECRET');
    expect(JSON.parse(out.content)).toMatchObject({ error: 'internal' });
    expect(logged).toHaveLength(1);
  });

  it('survives a logger that throws', async () => {
    const out = await run(
      { arguments: { topic: 'x' } },
      () => Promise.reject(new Error('bug')),
      () => {
        throw new Error('logger down');
      },
    );
    expect(out.status).toBe('error');
  });

  it('cuts a result that is too large to a stub with a hint instead of failing', async () => {
    const out = await run({ arguments: { topic: 'x' } }, () =>
      Promise.resolve({ content: 'x'.repeat(70_000) }),
    );
    expect(JSON.parse(out.content)).toMatchObject({
      truncated: true,
      hint: expect.any(String) as string,
    });
    expect(out.status).toBe('done');
    expect(out.truncated).toBe(true);
  });
});
