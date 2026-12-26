/** One `text/event-stream` frame: the `event:` name and its parsed JSON `data:`. */
export interface SseFrame {
  event: string;
  data: unknown;
}

function parseFrame(block: string): SseFrame | undefined {
  let event = 'message';
  const data: string[] = [];
  for (const line of block.split('\n')) {
    if (line === '' || line.startsWith(':')) continue; // keep-alive comments
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }
  if (data.length === 0) return undefined;
  try {
    return { event, data: JSON.parse(data.join('\n')) };
  } catch {
    return undefined; // a frame that is not JSON is ignored
  }
}

/**
 * Reads the frames of a streamed response until it ends. Stops (and cancels the body) when the
 * signal aborts or the consumer stops iterating. Comments (`: ping`) and bad frames are skipped.
 */
export async function* readSseFrames(
  response: Response,
  signal: AbortSignal,
): AsyncGenerator<SseFrame> {
  const reader = response.body?.getReader();
  if (reader === undefined) return;
  const decoder = new TextDecoder();
  let buffer = '';
  const onAbort = (): void => {
    reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', onAbort);
  try {
    while (!signal.aborted) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      // A CR at the very end may be half of a CRLF: leave it until the next chunk.
      const keep = buffer.endsWith('\r') ? 1 : 0;
      const head = buffer.slice(0, buffer.length - keep).replace(/\r\n?/g, '\n');
      buffer = head + buffer.slice(buffer.length - keep);
      let end = buffer.indexOf('\n\n');
      while (end >= 0) {
        const frame = parseFrame(buffer.slice(0, end));
        buffer = buffer.slice(end + 2);
        if (frame !== undefined) yield frame;
        end = buffer.indexOf('\n\n');
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    reader.cancel().catch(() => undefined);
  }
}
