# Web client conventions (from P2-19), for P2-20 to P2-25

- Query keys: `src/web/features/live/queryKeys.ts` (`items`, `item`, `itemDetails`, `history`, `sprints`, `events`, `members`, `retro`, `view`), all under `['board', key]`. Use them so stream invalidations reach your queries. Item detail is `queryKeys.item(key, itemKey)`.
- `queryFn`: `getJson<T>(path)` from `src/web/api/query.ts` (passes the AbortSignal, throws `ApiQueryError` with the API error `code`). `createQueryClient({retry:false})` for tests.
- Announcer text reads item `key` and `columnName` from cached `{items:[...]}` (list) or `{item}` (detail). Keep those field names in cached shapes.
- `useBoard()` → `{board, columns, role, membershipRole, sprint, anson}`; columns carry `version` for `column.*` commands.
- Placeholders in `src/web/pages/BoardPages.tsx` (Board, Backlog, Retro, Home, board Settings) are to be replaced. `/b/:key/items/:itemKey` currently renders the Board placeholder (the drawer goes there).
- Routes: `/b/:key` with children `index`, `board`, `backlog`, `retro`, `retro/:retroId`, `settings/:tab?`, `items/:itemKey`, `*`.
- Writes: after a mutation, `invalidateQueries` on the board key. Own-action frames are not announced but still refetch.
- Test fakes: `FakeEventSource`, `FakeLocks`, `FakeChannelBus`, `fakeDeps` in `src/web/features/live/streamFakes.ts`. Shell tests mock `fetch` by URL (`src/web/app/Shell.test.tsx`).
- Phase 1 pages (auth, settings, setup) still use `api` + `useLatest`, not TanStack Query.
- See also `.agents/notes/web-api.md` for the REST shapes.
