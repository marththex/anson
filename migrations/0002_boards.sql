-- 0002: boards, board_state, board_members, columns, the foreign key from invites.board_id, and a
-- stricter Anson guard (design 3.1, 3.2, 3.3, 3.5).
--
-- The runner runs this file in one transaction as the owner role. Default privileges give
-- anson_app SELECT and INSERT; UPDATE is granted below per column, only on the columns the command
-- layer changes. Nothing here grants DELETE or TRUNCATE.
--
-- CHECK bounds match src/shared/commands/boards.ts and common.ts (name lengths, WIP limit,
-- status groups, autonomy modes, ISO weekdays, sprint lengths).

-- ---------------------------------------------------------------------------------------------
-- The Anson user's username and active flag are frozen too (P1-13 review L5: renaming the row
-- would free the reserved name 'anson'). CREATE OR REPLACE keeps the trigger from 0001 attached.
-- ---------------------------------------------------------------------------------------------
create or replace function guard_anson_user() returns trigger
language plpgsql
as $$
begin
  if old.kind = 'anson' and (
    new.id is distinct from old.id
    or new.kind is distinct from old.kind
    or new.role is distinct from old.role
    or new.password_hash is distinct from old.password_hash
    or new.username is distinct from old.username
    or new.is_active is distinct from old.is_active
  ) then
    raise exception 'the Anson user cannot be changed' using errcode = 'restrict_violation';
  end if;
  if old.kind <> 'anson' and new.kind = 'anson' then
    raise exception 'a user cannot become Anson' using errcode = 'restrict_violation';
  end if;
  return new;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- boards. The primary key is the unique (id) that every child's board_id points at; children
-- reference their own parents with composite (board_id, id) keys.
-- ---------------------------------------------------------------------------------------------

-- ISO weekdays 1 (Monday) to 7 (Sunday): 1 to 7 distinct values, no nulls.
create function is_iso_weekday_set(days smallint[]) returns boolean
language sql
immutable
as $$
  select days is not null
    and cardinality(days) between 1 and 7
    and days <@ array[1, 2, 3, 4, 5, 6, 7]::smallint[]
    and cardinality(days) = (select count(distinct d) from unnest(days) as d)
$$;

create table boards (
  id uuid primary key default gen_random_uuid(),
  key text not null,
  name text not null,
  timezone text not null,
  working_days smallint[] not null,
  sprint_length_days int not null,
  sprint_start_dow smallint not null,
  autonomy_mode text not null,
  autonomy_custom boolean not null default false,
  budget_run_tokens int not null default 100000,
  budget_day_tokens int not null default 2000000,
  stale_days int not null default 3,
  created_by uuid not null references users (id),
  created_at timestamptz not null default now(),
  archived_at timestamptz,
  version int not null default 1,
  constraint boards_key_unique unique (key),
  constraint boards_key_check check (key ~ '^[A-Z][A-Z0-9]{1,5}$'),
  constraint boards_name_check check (char_length(name) between 1 and 100),
  constraint boards_timezone_check check (char_length(timezone) between 1 and 64),
  constraint boards_working_days_check check (is_iso_weekday_set(working_days)),
  constraint boards_sprint_length_check check (sprint_length_days in (7, 14, 21, 28)),
  constraint boards_sprint_start_dow_check check (sprint_start_dow between 1 and 7),
  constraint boards_autonomy_mode_check check (autonomy_mode in ('autopilot', 'supervised')),
  constraint boards_budget_run_tokens_check check (budget_run_tokens >= 0),
  constraint boards_budget_day_tokens_check check (budget_day_tokens >= 0),
  constraint boards_stale_days_check check (stale_days between 1 and 365),
  constraint boards_version_check check (version >= 1)
);

create index boards_created_by_idx on boards (created_by);

-- Phase 1 left invites.board_id as a plain nullable uuid; it now points at a board.
alter table invites
  add constraint invites_board_id_fkey foreign key (board_id) references boards (id);

-- ---------------------------------------------------------------------------------------------
-- board_state: counters and Anson switches. No version column: changes here never bump
-- boards.version. One row per board, created with the board by the command layer.
-- ---------------------------------------------------------------------------------------------
create table board_state (
  board_id uuid primary key references boards (id),
  next_item_number int not null default 1,
  next_sprint_number int not null default 1,
  anson_paused boolean not null default false,
  drafting_warmup boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint board_state_next_item_number_check check (next_item_number >= 1),
  constraint board_state_next_sprint_number_check check (next_sprint_number >= 1)
);

-- ---------------------------------------------------------------------------------------------
-- board_members: removed_at keeps history (nothing is deleted). Anson can be a member or viewer
-- but never an owner; the id is the fixed one from 0001.
-- ---------------------------------------------------------------------------------------------
create table board_members (
  board_id uuid not null references boards (id),
  user_id uuid not null references users (id),
  role text not null,
  removed_at timestamptz,
  added_by uuid not null references users (id),
  created_at timestamptz not null default now(),
  primary key (board_id, user_id),
  constraint board_members_role_check check (role in ('owner', 'member', 'viewer')),
  constraint board_members_anson_not_owner_check
    check (user_id <> '00000000-0000-4000-8000-00000000a501'::uuid or role <> 'owner')
);

create index board_members_user_id_idx on board_members (user_id) where removed_at is null;

-- ---------------------------------------------------------------------------------------------
-- columns: the status group is fixed at creation (design 3.3), so anson_app has no UPDATE on it.
-- rank is a fractional key (src/shared/rank.ts): base-62 digits, never ending in '0'.
-- ---------------------------------------------------------------------------------------------
create table columns (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references boards (id),
  name text not null,
  status_group text not null,
  rank text collate "C" not null,
  wip_limit int,
  created_at timestamptz not null default now(),
  archived_at timestamptz,
  version int not null default 1,
  constraint columns_board_id_id_key unique (board_id, id),
  constraint columns_name_check check (char_length(name) between 1 and 60),
  constraint columns_status_group_check
    check (status_group in ('todo', 'in_progress', 'review', 'done', 'parking_lot')),
  constraint columns_rank_check check (rank ~ '^[0-9A-Za-z]*[1-9A-Za-z]$'),
  constraint columns_wip_limit_check check (wip_limit is null or wip_limit between 1 and 999),
  constraint columns_version_check check (version >= 1)
);

create index columns_board_rank_idx on columns (board_id, rank) where archived_at is null;

-- ---------------------------------------------------------------------------------------------
-- Grants. SELECT and INSERT come from default privileges and are repeated for clarity. UPDATE is
-- per column: ids, board ids, keys, creators and creation times never change.
-- ---------------------------------------------------------------------------------------------
grant select, insert on boards, board_state, board_members, columns to anson_app;

grant update (
  name, timezone, working_days, sprint_length_days, sprint_start_dow, autonomy_mode,
  autonomy_custom, budget_run_tokens, budget_day_tokens, stale_days, archived_at, version
) on boards to anson_app;

grant update (
  next_item_number, next_sprint_number, anson_paused, drafting_warmup, updated_at
) on board_state to anson_app;

grant update (role, removed_at, added_by) on board_members to anson_app;

grant update (name, rank, wip_limit, archived_at, version) on columns to anson_app;
