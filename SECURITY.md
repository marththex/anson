# Security Policy

## Reporting a vulnerability

Please report security issues privately through GitHub private vulnerability reporting:

https://github.com/marththex/anson/security/advisories/new

Do not open a public issue or pull request for a vulnerability. Include the affected version or commit, steps to reproduce, and the expected impact.

## Supported versions

Anson is pre-release. Only the `main` branch receives security fixes until the first tagged release. After that, this table will list each supported version.

| Version        | Supported |
| -------------- | --------- |
| `main`         | Yes       |
| Latest release | Yes       |
| Older releases | No        |

## Known limitations

These limitations are known and documented. They are not yet fixed.

- **Retro metadata.** Anonymous retro items carry no author, timestamp, or vote in the application tables. Postgres system columns (`xmin`, `ctid`) and the WAL still record physical write order and transaction ids. A database superuser can read them, so the app does not defend against raw database access.
- **Pasted secrets.** If a user pastes a secret or personal data into a story, comment, or chat, the text is stored as written. The break-glass script `scripts/redact.ts` overwrites chosen text fields with `[redacted]` and writes an audit row. It must be run by the database owner, not by the app. Event history keeps every version of edited text in v1, and the script does not remove copies held in backups.

## Security design

- Secrets live in `${ANSON_DATA_DIR}/secrets.json` with mode 0600. They are not stored in the repository or logs.
- Cookies are HTTP-only and `SameSite=Lax`. Unsafe requests check a CSRF token and the Origin header.
- The runtime database role cannot DELETE rows.
