/**
 * REQ-SEC-07: `src/server/providers/http.ts` is the only module in `src/server` that performs
 * outbound HTTP. The scan itself (`scripts/check-outbound.ts`, also `npm run check:outbound`) parses
 * every non-test script under `src/server` with the TypeScript compiler; its rules are tested
 * with positive and negative fixtures in `scripts/check-outbound.test.ts`. This test runs it on
 * the real sources.
 */
import path from 'node:path';
import {
  OUTBOUND_ALLOW_LIST,
  outboundViolations,
  scanServer,
  sourceFiles,
} from '../../../scripts/check-outbound';
import { readFileSync } from 'node:fs';

describe('outbound HTTP guard (REQ-SEC-07)', () => {
  const root = process.cwd();
  const files = sourceFiles(root);

  it('scans the server sources', () => {
    expect(files.length).toBeGreaterThan(30);
    expect(files).toContain('src/server/providers/http.ts');
  });

  it('finds no outbound HTTP outside the allow-list', () => {
    expect(scanServer(root)).toEqual([]);
  });

  it('keeps every allow-list entry real and in use', () => {
    for (const rel of Object.keys(OUTBOUND_ALLOW_LIST)) {
      expect(files).toContain(rel);
      // An entry that no longer goes out would only widen the hole.
      expect(
        outboundViolations(readFileSync(path.join(root, rel), 'utf8'), rel).length,
      ).toBeGreaterThan(0);
    }
  });

  it('allows exactly the provider client', () => {
    expect(Object.keys(OUTBOUND_ALLOW_LIST)).toEqual(['src/server/providers/http.ts']);
  });
});
