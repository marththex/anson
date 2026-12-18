# P2-01 review: fractional rank keys

Verdict: approved (0 high, 0 medium, 3 low).

## Verification run
- `npm test -- src/shared/rank`: 10 tests pass, 0 snapshots.
- `npx eslint src/shared`: clean. `npx prettier --check src/shared`: clean.
- `npx tsc -p tsconfig.server.json --noEmit`: clean. `tsc -p tsconfig.test.json`: no errors mentioning rank.
- Fuzz (300,000 random valid pairs, lengths 1-4, plus null ends, via a throwaway script, since deleted): every `rankBetween` result was valid (non-empty, base-62, not ending in `0`) and strictly between its neighbours. Distinct adjacent keys such as `A`/`A1` and `V`/`V1` always have a key between them, by extending the key.
- `rankBetweenMany(null|'A', null|'A1', n)` stays sorted for n up to 100,000 (max key length 5). 70 inserts into the same gap reach about 13-15 characters, so the 64-character limit is reached only by pathological sequences.
- Postgres check on a real throwaway embedded cluster (PG 17.12, `datcollate = C`): about 7,900 distinct generated keys (random keys, `rebalanceKeys(5000)`, `Z a A 0 z 9 a0b`) went into a `text collate "C"` column. `ORDER BY k COLLATE "C"` matched JS `<` order exactly. Cluster stopped and its directory removed; no postgres process left.
- Design 3.4 conformance: alphabet, `rankInitial() === 'V'`, `rankAfter`/`rankBefore` as `rankBetween` with a null end, never ends in `0`, `needsRebalance` true only above 64 characters, `rebalanceKeys(n)` gives 4-character, ascending, evenly spaced keys that never end in `0`. The bump for a key ending in `0` cannot collide with the next key, because step >= 2 is enforced.
- Unicode and whitespace: `isValidRank` rejects `é`, `-`, empty and a trailing newline (JS `$` without the `m` flag does not match before a trailing newline).

## Findings

### LOW-1 `src/shared/rank.test.ts:106,111,122`: vacuous assertion and dead variable
`crossed` is computed in the 4000-insert loop and then only checked with `expect(typeof crossed).toBe('boolean')`, which always passes. Fix: delete `crossed` and its `needsRebalance` call in the loop and line 122. The second half of the test already covers the rebalance trigger.

### LOW-2 `src/shared/rank.test.ts:143`: assertion is hard to read and partly redundant
`expect(changed).toEqual(moved ? [mover] : changed.length ? [mover] : [])` followed by `if (moved) expect(changed).toEqual([mover])` says the same thing twice. When the position is unchanged the new key may differ from the old one, so the test allows either outcome. This is correct but obscure. Fix: replace both lines with `expect(changed.every((id) => id === mover)).toBe(true); if (moved) expect(changed).toEqual([mover]);`. The test also models ranks in a Map, so "exactly one row changes" holds by construction. P2-09's integration test is what proves it against the database.

### LOW-3 `src/shared/rank.ts:52-55`: throwing API and P2-09 neighbours
Throwing `Error` on bad input is consistent with AGENTS.md (a bug, not an expected failure), and the choice is recorded in `docs/decisions.md`. But design 3.4 says tied keys are tolerated ("Ties sort by `id`"). If the DB ever holds two equal keys, `rankBetween(a, a)` throws, so a move between those two items would be a 500. A user could not trigger this through input alone, because the command layer reads neighbours under lock. Note for P2-09: derive neighbours from the database, exclude the moved item itself, and map a thrown rank error to an internal error or trigger `rank.rebalance`. No change is needed in P2-01. The API (`rankBetween(a|null, b|null)`) fits P2-09's `{afterItemId|beforeItemId}` and the P2-21 Move up, Move down, To top and To bottom menu.

## Observations (no action)
- `rankBetween` does not cap length; keys over 64 characters are valid and `needsRebalance` is the signal, as designed.
- `rebalanceKeys` can start with `0` (for example n=1000), which is valid and leaves room below, since `rankBefore('0…')` works.
- No `any`, no snapshots, seeded PRNG used. The `docs/decisions.md` P2-01 entry is accurate.
