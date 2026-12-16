# Anson

Anson is a self-hosted, open-source (Apache 2.0) agentic scrum master. It runs a lightweight scrum board and manages it for the team: drafting and refining stories, keeping the board clean, running the sprint routine, answering questions about progress, and producing charts and reports. People talk to Anson by chat or voice. It is not a clone of Jira or Azure DevOps.

## Principles

- **People steer.** Anson drafts and proposes. People approve, and they can undo what Anson did.
- **The UI is simple.** The board is the context for everything Anson does.
- **Tested code computes every metric.** The model explains numbers; it never calculates them.
- **Everything Anson does is visible and reversible.** Each change has a reason and an activity entry.
- **Any OpenAI-compatible model works.** Pick a provider through configuration only.
- **Data stays on your host by default.**

## Quick start

<!-- quickstart -->

Requirements: Docker with Compose v2.

```
cp .env.example .env
docker compose up -d --wait
docker compose logs anson
```

The last command prints the one-time setup code. Open http://localhost:3000 and enter it in the setup wizard. The app listens only on localhost by default. If port 3000 is taken, change `ANSON_PORT` in `.env` and also set `ANSON_PUBLIC_URL` to match (for example `http://localhost:3001`), because `.env.example` sets `ANSON_PUBLIC_URL` to port 3000.

<!-- /quickstart -->

## Backup and restore

Back up the database and the secrets volume. The secrets volume holds the encryption key, so a database backup alone cannot be restored without it.

```
# backup (database + secrets volume)
docker compose exec -T postgres pg_dump -U anson_owner -Fc anson > anson-$(date +%F).dump
docker run --rm -v anson_anson-data:/data -v "$PWD":/backup busybox tar czf /backup/anson-data-$(date +%F).tgz -C /data .

# restore into a fresh stack
docker compose up -d postgres
docker compose run --rm migrate                       # creates roles; schema is then replaced by the dump
docker compose exec -T postgres pg_restore -U anson_owner -d anson --clean --if-exists --no-owner < anson-YYYY-MM-DD.dump
docker run --rm -v anson_anson-data:/data -v "$PWD":/backup busybox tar xzf /backup/anson-data-YYYY-MM-DD.tgz -C /data
docker compose up -d
```

The volume names assume a Compose project named `anson`. If you used another project name, replace `anson_` with your project prefix.

## Run without Docker

For development, you need Node 22 or 24 and npm.

```
npm ci
npm run dev
```

`npm run dev` will start the server and web UI with embedded PostgreSQL, so no Docker or separate database is needed. Until the development task lands in a later step of this phase, `npm run dev` exits with a "not implemented" message. See [CONTRIBUTING.md](CONTRIBUTING.md) for the full development workflow.

## License

Apache 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

## Contributing and security

- [CONTRIBUTING.md](CONTRIBUTING.md): DCO sign-off, commit format, and how to run `npm run verify`.
- [SECURITY.md](SECURITY.md): how to report a vulnerability privately.
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md): community standards.
