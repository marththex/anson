-- 0004: indexes for the events feed filters (P2-15, design 5.2). The feed pages a board's events by
-- id, newest first, and can filter by one person (actor_id) or by actor type (user, anson, system);
-- without these the planner scans every event of the board in id order and filters afterwards.
-- The item filter (board_id, item_id, id) and the type filter (board_id, type, id) already exist
-- from 0003. Indexes only: no data, grants or constraints change.

create index events_board_actor_idx on events (board_id, actor_id, id) where actor_id is not null;
create index events_board_actor_type_idx on events (board_id, actor_type, id);
