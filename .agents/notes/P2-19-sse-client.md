# Notes for P2-19 (web live-updates hook), from the P2-13 coder and review

- Endpoint: `GET /api/boards/:key/stream`. Cookie-only and GET-only (no CSRF token, no Authorization header). Counts against the global 300/min per-IP limit.
- Register `addEventListener('board' | 'resync' | 'retro')`. `onmessage` does not receive named events.
- `board` frames: `data` = `{id, type, entityType, entityId, itemId, entityVersion, actorType, actorId}`. `data.type` is the event type (e.g. `item.moved`, `board.memberRemoved`, `board.ranksRebalanced`). Map it to TanStack Query invalidations; use `entityType`/`entityId`/`itemId` for targeted invalidation. Frames carry no text, so fetch names and titles through normal GETs.
- `resync`: refetch everything for the board. After a bridge reconnect it has no `id`. After a gap (>500 missed) or a stale/too-high Last-Event-ID it carries `id` = the board's newest event id, so EventSource resumes from there.
- `retro`: `{retroId}`, no `id`, not replayed. Refetch the open retro.
- Frame `id`s are strictly ascending per board. Dropping any frame whose id is not above the last seen is safe.
- Stream end on member removal or deactivation: the stream just ends. The server sends `retry: 3000` first. EventSource reconnects once, gets 401 or 404 (a non-200 stops retries); treat that as access lost.
- The stream's 60 s re-check does not slide the session idle expiry. A tab open more than 14 days with no other API calls is cut off.
- A slow client that falls 1 MiB behind is disconnected (destroy); EventSource will reconnect and replay via Last-Event-ID.
