-- 0007: the run writer (P3-20, design 3.2 "Anson", 4.2, 7.3, 7.9; REQ-AUTO-12, REQ-CHAT-02).
--
-- The agent loop now writes anson_runs, model_calls and anson_messages, so the run row becomes the
-- one owner of a run id: an event can no longer carry a run id that has no run on its board.
--
-- 1. events (board_id, run_id) -> anson_runs (board_id, id). 0006 left events.run_id a plain column
--    because existing command tests stamped synthetic run ids before a run writer existed. The
--    constraint is MATCH SIMPLE: events of people and the system have a null run_id and are not
--    checked. anson_runs (board_id, id) is already unique (anson_runs_board_id_id_key, 0006), which
--    is what a composite foreign key needs. A database that holds an event with a run id and no run
--    row (only test data can) fails here, loudly, instead of keeping an unowned id.
-- 2. Index on events (board_id, run_id, id): the activity page and undo.run read one run's events
--    of a board in id order, and the key also serves the foreign key's cascade check. Partial like
--    events_run_idx, since most events have no run. It replaces events_run_idx (run_id), which is
--    dropped: every reader of a run's events (undo.run, the activity feed) also filters on board_id,
--    so the old index only added write cost to every Anson event.
-- 3. model_calls.status gains 'cancelled': a call the person cancelled is neither a success nor a
--    provider failure, so nothing that counts status 'error' (a later error-rate or provider-health
--    view) can count it. error_code stays null unless the status is 'error'.
-- 4. Index on proposals (board_id, created_at): insertProposal reads the board's latest created_at
--    to keep it strictly increasing (P3-16); without it that read scans the board's proposals.
--
-- Grants: nothing to add. The loop writes anson_runs (insert, then update of status, finished_at,
-- the token counters, steps, writes and error_code), model_calls and anson_messages (insert only)
-- and locks one anson_conversations row per message (FOR UPDATE needs UPDATE on a column, which
-- 0006 grants for title, touched_retro and archived_at). The runtime role still cannot DELETE.

alter table events
  add constraint events_run_fkey
  foreign key (board_id, run_id) references anson_runs (board_id, id);

create index events_board_run_idx on events (board_id, run_id, id) where run_id is not null;

drop index events_run_idx;

alter table model_calls drop constraint model_calls_status_check;
alter table model_calls
  add constraint model_calls_status_check check (status in ('ok', 'error', 'cancelled'));

create index proposals_board_created_idx on proposals (board_id, created_at);
