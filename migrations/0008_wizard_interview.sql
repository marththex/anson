-- 0008: one live wizard interview per person and board (P3-29, design 7.4; REQ-DRAFT-05).
--
-- The question cap of the project interview is counted per person and board, and the wizard routes
-- return the person's live interview instead of making another. Two starts at the same moment must
-- not both insert: this partial unique index lets the second one conflict (`ON CONFLICT DO NOTHING`,
-- then re-select). An archived interview is not live, so it does not block a new one; its questions
-- still count toward the cap (the count reads every wizard conversation of the person on the board).
-- A database that already holds two live interviews of one person on one board (only a race of the
-- earlier build could make that) archives all but the oldest, so the index can be created.
update anson_conversations c
   set archived_at = now()
 where c.kind = 'wizard' and c.archived_at is null
   and exists (
     select 1 from anson_conversations o
      where o.board_id = c.board_id and o.user_id = c.user_id and o.kind = 'wizard'
        and o.archived_at is null and (o.created_at, o.id) < (c.created_at, c.id));

create unique index anson_conversations_wizard_live_key
  on anson_conversations (board_id, user_id)
  where kind = 'wizard' and archived_at is null;
