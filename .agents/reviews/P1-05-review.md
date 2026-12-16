# P1-05 re-review

Reviewed: NOTICE, CONTRIBUTING.md, SECURITY.md, CODE_OF_CONDUCT.md, README.md.

## Checks
- README marker verify command (node -e): passes.
- `npm run lint`: eslint passes. Prettier warns only on compose.yaml, which belongs to another task. `npx prettier --check` on the four .md files is clean. NOTICE has no Prettier parser, so it is skipped by `prettier --check .`.
- LICENSE: unchanged.
- CODE_OF_CONDUCT.md diffed against canonical Contributor Covenant 2.1 (EthicalSource/contributor_covenant, release branch). The only differences are:
  - the Hugo front matter, which is not part of the text;
  - `-` list markers instead of `*`, which is Prettier formatting;
  - the contact placeholder `[MAINTAINER: add the enforcement contact before the first public release]` instead of `[INSERT CONTACT METHOD]`, which is acceptable and is not an invented email.
  "caste, color" is now present. No material wording differences remain.
- SECURITY.md: "receives" fixed.
- README: the quick start now says to change `ANSON_PUBLIC_URL` together with `ANSON_PORT`. The "Run without Docker" section now says `npm run dev` exits with a "not implemented" message until the development task lands. The backup and restore block is unchanged and matches design 17.5.
- No invented emails or URLs. The only repo-specific URL uses marththex/anson.

## Findings
HIGH: 0. MEDIUM: 0. LOW: 0.
