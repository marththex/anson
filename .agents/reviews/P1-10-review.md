# P1-10 re-review: static checks and Docker smoke script

Verdict: 0 HIGH, 0 MEDIUM, 3 LOW. Approved.

## What was run

- `npm test -- scripts/`: 7 suites, 61 tests, all pass. This includes the new `scripts/docker-smoke.test.ts`.
- `bash -n scripts/docker-smoke.sh`: ok. `npx shellcheck` 0.12.0: no findings.
- `eslint` and `prettier --check` on `scripts/*.ts`, `README.md` and `docs/decisions.md`: clean. `npm run typecheck`: clean.
- I did not run `npm run verify` again. The earlier failure was in `src/server/config.test.ts` (P1-11), and the coordinator said to ignore `src/server/`.

## Previous findings

- **M1 (MSYS path mangling): fixed.** The script exports `MSYS_NO_PATHCONV=1`. The backup directory is now `mktemp -d "$PWD/.anson-dev/smoke-backup.XXXXXX"`. That path is inside the repo, `.anson-dev/` is gitignored, and the trap removes the directory with `rm -rf "$backup_dir"`. With path conversion off, `/data`, `/backup` and `tar ... -C /data` reach Docker unchanged.
  - I tried a real `docker run -v <backup dir>:/backup busybox` mount to confirm the `/c/Users/...` path form. It could not finish: the `busybox` image pull hung on this host (no images were present). I stopped it and removed my temp directory. The mount form is therefore unverified here. The `/c/...` path is the standard Docker Desktop form, so I expect it to work. See LOW-1.
- **M2 (`ANSON_PUBLIC_URL`): fixed.** The export is gone. The script header and the decisions entry now say the URL defaults from `ANSON_PORT`, so `127.0.0.1:3123` exercises the loopback rules. The README sentence is corrected ("If port 3000 is taken, change `ANSON_PORT` in `.env`. The public URL follows it.") and stays between the quick-start markers. The quick-start check still passes.
- **LOW fixes confirmed.**
  - `ANSON_SUBNET=172.31.200.0/24` and `ANSON_CADDY_IP=172.31.200.10` are exported, and the caddy IP is inside the subnet.
  - `eval "$command" </dev/null`.
  - The SQL guard now blanks whole-line comments, then matches `DELETE\s+FROM` and `TRUNCATE` across lines, with a multi-line test case.
  - `scripts/docker-smoke.test.ts` is new. It covers the project name, subnet, `-p` on `down`, trap before `docker build` and `docker compose up`, no `prune`, `volume rm`, `rmi` or `network rm`, project-scoped `:/data` volumes, and the `.anson-dev` backup location.

## Subnet check (172.31.200.0/24 against this host)

- `docker network ls` shows only the default `bridge`, `host` and `none`. The bridge subnet is 172.17.0.0/16.
- Host adapters, from `ipconfig` and `route print`: 172.16.0.0/16 (LAN, 172.16.0.102) and 172.31.176.0/20 (the Hyper-V or WSL adapter, 172.31.176.1). The /20 covers 172.31.176.0 through 172.31.191.255.
- 172.31.200.0/24 overlaps none of these (200 is above 191), and neither does the CADDY address 172.31.200.10. There is no clash with Docker Desktop's current networks. The previous default, 172.30.77.0/24, is also clear, so the earlier clash would only have been with a running `anson` stack.
- The `p103rev_*` volumes on the host belong to another reviewer's Compose project. Neither the script nor my checks touch them.

## Smoke script safety (re-read)

- No change to the earlier conclusions: separate project `anson-smoke`, EXIT trap installed before any work, teardown pinned with `-p`, `.env` refusal path clears the trap first, and no prune, volume removal or image removal. The only deletions are `.env` (only when the script created it) and its own backup directory.
- The edits did not alter safety. `${PROJECT}_anson-data` is still the only volume mounted.

## LOW

1. Mounting the backup directory through `docker run -v /c/Users/.../.anson-dev/smoke-backup.X:/backup` is unverified on this host (the busybox pull hung). Worth confirming on the first real run on this machine.
2. `docker-smoke.test.ts` says "on every teardown call" but asserts only that some `down` has `-p "$PROJECT" ... -v`. The restore step's own `docker compose down -v --remove-orphans` is unpinned and relies on the exported `COMPOSE_PROJECT_NAME`. That is safe, but the test is weaker than its name. Either pin it with `-p` or loosen the title.
3. The `.env` refusal remains. A developer with a real `.env` has to move it first. Acceptable, as noted before.

## Acceptance criteria

All met. Quick-start extraction and test, compose and workflow assertions, prod-deps check (verified earlier against a real `npm ci --omit=dev` tree), smoke script structure (`bash -n` and shellcheck pass), SQL guard and DCO test.
