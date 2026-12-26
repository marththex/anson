import { render, screen, within } from '@testing-library/react';
import { ConnectionReport, TOOL_UNRELIABLE_WARNING } from './ConnectionReport.js';
import type { ConnectionReportView } from './modelTypes.js';

// The report the server makes for 2 of 3 tool trials carries the warning twice: `toolCall.warn` and
// the same sentence in `warnings` (src/server/providers/test-connection.ts). The Ollama e2e spec
// (e2e/ollama/test-connection.spec.ts) asserts it scoped to the Tool call row and the Warnings list;
// real runs are 3 of 3, so this test pins the n < 3 rendering that the spec relies on.
function report(passed: number): ConnectionReportView {
  const unreliable = passed > 0 && passed < 3;
  return {
    plain: { ok: true, ms: 10 },
    toolCall: {
      ok: passed > 0,
      passed,
      of: 3,
      ms: 20,
      ...(unreliable && { warn: 'unreliable' as const }),
    },
    jsonSchema: { ok: true, mode: 'native', ms: 5 },
    streaming: { ok: true, ms: 5, detected: 'sse' },
    warnings: unreliable ? [TOOL_UNRELIABLE_WARNING] : [],
  };
}

describe('ConnectionReport tool-call warning', () => {
  it('shows the warning in the Tool call row and in the Warnings list for 2 of 3', () => {
    render(<ConnectionReport report={report(2)} stored />);
    const row = screen.getByText('Tool call:').closest('li');
    expect(row).not.toBeNull();
    expect(row).toHaveTextContent('2 of 3 trials passed');
    expect(row).toHaveTextContent(/does not make tool calls reliably/);
    const list = screen.getByRole('list', { name: 'Warnings' });
    expect(within(list).getByText(/does not make tool calls reliably/)).toBeInTheDocument();
    expect(screen.getAllByText(/does not make tool calls reliably/)).toHaveLength(2);
  });

  it('shows no warning for 3 of 3', () => {
    render(<ConnectionReport report={report(3)} stored />);
    expect(screen.queryByText(/does not make tool calls reliably/)).not.toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Warnings' })).not.toBeInTheDocument();
  });
});
