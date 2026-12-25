/**
 * What the loop tells the caller's `logError` about an exception (P3-20 review A L8). A thrown
 * error can carry text of a prompt, a model reply or a provider body (a `ZodError` quotes the value
 * it refused, a handler may build a message from model text), and AGENTS.md forbids those in logs
 * at default levels. So the caller gets the error's name, a short machine code when it has one
 * (a PostgreSQL SQLSTATE, a Node `ECONNRESET`), the run id and the tool name, never the message,
 * the stack, a `cause` or `issues`.
 */
export interface RunErrorInfo {
  /** The error's class name (`Error`, `TypeError`, `ZodError`), or `unknown` for a thrown non-error. */
  name: string;
  runId: string;
  /** A code such as `40P01` or `ECONNRESET`, when the error has a short one. */
  code?: string;
  /** The registered tool whose handler threw. */
  tool?: string;
}

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const CODE = /^[A-Za-z0-9_]{1,32}$/;

export function describeError(e: unknown, runId: string, tool?: string): RunErrorInfo {
  const info: RunErrorInfo = { name: 'unknown', runId };
  if (e instanceof Error) info.name = NAME.test(e.name) ? e.name : 'Error';
  const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && CODE.test(code)) info.code = code;
  if (tool !== undefined) info.tool = tool;
  return info;
}
