import { parseSeedArgs } from './cli.js';

describe('parseSeedArgs', () => {
  it('has the documented defaults', () => {
    expect(parseSeedArgs([])).toEqual({
      seed: '1',
      boardKey: 'DEMO',
      anchor: '2026-03-09',
      ownerAdmin: false,
      password: undefined,
      ifEmpty: false,
      force: false,
      help: false,
    });
  });

  it('reads --seed and --board-key in both spellings', () => {
    expect(parseSeedArgs(['--seed', '7', '--board-key=ABC'])).toMatchObject({
      seed: '7',
      boardKey: 'ABC',
    });
    expect(parseSeedArgs(['--anchor', 'today', '--owner-admin', '--help'])).toMatchObject({
      anchor: 'today',
      ownerAdmin: true,
      help: true,
    });
  });

  it('reads the safety options', () => {
    expect(parseSeedArgs(['--password', 'long-enough-1', '--if-empty', '--force'])).toMatchObject({
      password: 'long-enough-1',
      ifEmpty: true,
      force: true,
    });
  });

  it('explains a mistake in words', () => {
    expect(parseSeedArgs(['--seed'])).toBe('--seed needs a value.');
    expect(parseSeedArgs(['--nope'])).toMatch(/Unknown option/);
    expect(parseSeedArgs(['--board-key', 'x'])).toMatch(/board-key/);
  });
});
