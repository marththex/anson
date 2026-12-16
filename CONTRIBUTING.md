# Contributing to Anson

Thanks for helping. Anson is Apache 2.0 licensed, and contributions are accepted under the same license.

## Developer Certificate of Origin (DCO)

Every commit must carry a `Signed-off-by` line certifying the [Developer Certificate of Origin](https://developercertificate.org/). Add it with `git commit -s`:

```
git commit -s -m "fix(server): handle empty board list"
```

Commits without the sign-off cannot be merged.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/), for example:

- `feat(server): add setup code check`
- `fix(web): keep the board filter after reload`
- `docs: clarify backup steps`

## Getting started

Requirements: Node 22 or 24 (`engines.node` is `>=22`) and npm. Docker is not needed for development or tests. The test suite and the development database use embedded PostgreSQL, so no Docker and no separate database server are required.

```
npm ci
npm run verify
```

`npm run verify` runs lint, typecheck, tests with coverage (80% global line threshold), and the build. Run it before you open a pull request.

Other useful commands:

- `npm run lint`: ESLint and Prettier check. `npm run format` fixes formatting.
- `npm test`: Jest.
- `npm run typecheck`: TypeScript for the server, web and test configs.

## Pull requests

- Keep each pull request focused on one change, and describe what changed and why.
- Add or update tests for behavior you change. Tests must not call real model providers or other outside services.
- Do not commit `.env` files, `.anson-dev/`, or secrets.
- Architecture and rules are in `docs/design.md` and `AGENTS.md`. Read `AGENTS.md` before writing code.

## Security issues

Do not open a public issue for a vulnerability. Follow [SECURITY.md](SECURITY.md).

## Code of conduct

Participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md).
