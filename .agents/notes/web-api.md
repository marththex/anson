# Notes for the web tasks (P2-19 onwards), from the P2-14 coder

- Writes: one wrapper, `POST /api/boards/:key/commands/:name` with `{input}` plus the `X-CSRF-Token` from `GET /api/auth/session`. `POST /api/boards` (board.create) takes the same `{input}` envelope and answers 201. Treat any 2xx as success. `200 {status:'applied', value, eventIds}`; `202 {status:'proposed', proposalId}` only from Phase 3.
- Board switcher: `GET /api/boards` → `{items:[{id,key,name,archived,role,membershipRole}], nextCursor:null}`. `GET /api/auth/session` still returns `boards: []`. `?all=1` is Admin-only (403 otherwise) and includes archived boards.
- Board view: `GET /api/boards/:key` → `{board, columns, role, membershipRole, sprint, anson}`. Columns carry `version` (needed as `expectedVersion` for `column.*` commands); board has `version`; `sprint` = active else next planned else null; `anson` = `{userId, paused}`.
- Members: `GET /api/boards/:key/members` → `{items, sprint, nextCursor:null}`; live members, Anson last, no email; `capacity {daysOff, focusFactor}` for that sprint or null.
- Errors: body `error` has `code`, `message`, optional `fields[{path,message}]`, and `requestId` (also the `X-Request-Id` header). `version_conflict` 409 has `error.current`. `undo_conflict` 409 has `error.fields[{path:'events.<id>', message}]`. `internal` has no message. Status table: design §5.4.
- Item and sprint list reads come from P2-15 (design §5.2); not available before it.
