# P1-04 re-review: CI workflows, Dependabot, release draft, DCO script

Reviewer: independent. Scope: `.github/workflows/{ci,codeql,security,docker-smoke,release}.yml`, `.github/dependabot.yml`, `scripts/check-dco.mjs`.

Verdict: APPROVED (0 HIGH, 0 MEDIUM, 3 LOW).

## Previous findings

- H1 (codeql-action pinned to a tag object): FIXED. Both `init` and `analyze` now use `536ab0cf61cdc964bbc218ac93b5274e7c297b2c # v4.39.7`. `git ls-remote ... refs/tags/v4.39.7^{}` returns that SHA, and the GitHub commits API returns 200 for it.
- M1 (docker-smoke had no Node or Playwright setup): FIXED. The job now runs checkout, setup-node 24 with npm cache, `npm ci`, `npx playwright install --with-deps chromium`, then `bash scripts/docker-smoke.sh`.
- M2 (trivy-action v0.9.2): FIXED. Both security.yml and release.yml use `aquasecurity/trivy-action@ed142fd0673e97e23eac54620cfb913e5ce36c25 # v0.36.0`. `ls-remote` shows `refs/tags/v0.36.0^{}` is that commit (the tag itself is annotated, and the commit is the one pinned). The commits API returns 200 (dated 2026-04-22). The release scan now sets `TRIVY_USERNAME: ${{ github.actor }}` and `TRIVY_PASSWORD: ${{ secrets.GITHUB_TOKEN }}` (the token already has `packages: write` in that job).
- L1 (gitleaks permissions and comments): FIXED. Job-level `contents: read` plus `pull-requests: read`, and `GITLEAKS_ENABLE_COMMENTS: 'false'`.
- L3 (`latest` on pre-release tags): FIXED. `type=raw,value=latest,enable=${{ !contains(github.ref_name, '-') }}`.
- L5 (merge commits): FIXED. The script uses `git rev-list --no-merges`. Checked in a temp repo: a merge commit is not flagged, an unsigned regular commit still is.
- L6 (docker-compose in Dependabot): FIXED. Weekly `docker-compose` ecosystem added; npm, docker, github-actions kept.
- L2 and L4: deferred, see below.

## Verification run

- All six YAML files parse with js-yaml. `npx prettier --check .github scripts/check-dco.mjs` is clean.
- `node scripts/check-dco.mjs HEAD~0..HEAD` prints "no commits" and exits 0 (verify command passes). Full-history `HEAD` exits 1 naming a202a3f; no argument and bad revisions exit 2.
- All 12 distinct pinned action SHAs re-verified with `git ls-remote` against their version comments: checkout v6.0.3 (peeled commit df4cb1c), setup-node v7.2.0, upload-artifact v7.0.2, qemu v4.4.0, buildx v4.4.1, login v4.8.0, metadata v6.2.0, build-push v7.4.0, gitleaks v3.0.0, codeql-action v4.39.7 (peeled 536ab0c), trivy-action v0.36.0 (peeled ed142fd). All match, and all are commits.
- Permissions remain least-privilege (top-level `contents: read`; `security-events: write` only on CodeQL; `packages: write` only on release). `persist-credentials: false` everywhere. Only `GITHUB_TOKEN` is used and never echoed. release.yml triggers only on `v*` tag pushes.
- Referenced scripts: `check-prod-deps.mjs` and `docker-smoke.sh` come from P1-10; `npm run e2e` and `test:e2e:smoke` are stubs until P1-27. No workflow depends on a script no task creates.
- Brief checklist (lint, typecheck, 80% coverage gate, build; image scan, secret scan, CodeQL; Dependabot; amd64 and arm64 to GHCR; DCO): all met.

## DCO behavior

- `pull_request`: checks `base.sha..head.sha` with `fetch-depth: 0`, so exactly the PR's own commits, excluding merge commits. Matches design 17.4 ("every PR commit").
- `push` to main: not checked (the job is PR-only). Matches design and REQ-OSS-02.
- Initial commit a202a3f (no sign-off): an ancestor of every base SHA, so never in a PR range and cannot fail a PR. Only flagged when the script is pointed at a range that includes it (full history exits 1).

## Remaining findings

### HIGH

None.

### MEDIUM

None.

### LOW

L2 (deferred). Design 17.6 mentions hadolint and `docker compose config` as static checks in CI; no workflow adds them. Add to a later task (P1-10 or P8-04).

L4 (deferred, draft). release.yml publishes without a verify gate or a check that the tag is on main, and Trivy runs after the push. This matches design 17.4's order; P8-04 finalizes.

L7 (new, minor). check-dco.mjs accepts a `Signed-off-by: Name <email>` line anywhere in the message body, not only in the trailer block. Acceptable for a first version.

## Notes outside scope

- `npm run lint` was failing on `compose.yaml` formatting in the earlier pass (another task's file); not part of this review.
- ci.yml `e2e` and the smoke job depend on P1-26/P1-27 for real e2e scripts; until then they are stubs that exit 1 (expected per plan).
