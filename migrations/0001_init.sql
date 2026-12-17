-- 0001: instance tables (users, sessions, invites, password_resets, instance_settings,
-- audit_log) and the fixed Anson user (design 3.1, 3.2, 3.5).
--
-- The runner owns schema_migrations and runs this file in one transaction as the owner role.
-- Default privileges give anson_app SELECT and INSERT only; UPDATE is granted explicitly on each
-- mutable table below, and never on an append-only table. Nothing here grants DELETE or
-- TRUNCATE, and nothing stores an IP address or a user agent (REQ-ACC-08).

-- ---------------------------------------------------------------------------------------------
-- users: people and Anson. Only what the app needs: names, role, active flag, timestamps.
-- ---------------------------------------------------------------------------------------------
create table users (
  id uuid primary key default gen_random_uuid(),
  kind text not null default 'human',
  username text not null,
  email text,
  display_name text not null,
  password_hash text,
  role text not null default 'user',
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_seen_at timestamptz,
  constraint users_kind_check check (kind in ('human', 'anson')),
  constraint users_role_check check (role in ('admin', 'user')),
  constraint users_username_check check (char_length(username) between 1 and 100),
  constraint users_display_name_check check (char_length(display_name) between 1 and 200),
  constraint users_email_check check (email is null or char_length(email) between 3 and 320),
  -- Anson has no password and so can never log in.
  -- Only Argon2id hashes are stored, so a plaintext password cannot be saved by mistake.
  constraint users_password_hash_check
    check (password_hash is null or password_hash like '$argon2id$%'),
  constraint users_anson_no_password_check check (kind = 'human' or password_hash is null),
  -- Anson is never an admin.
  constraint users_anson_role_check check (kind = 'human' or role = 'user')
);

create unique index users_username_lower_key on users (lower(username));
create unique index users_email_lower_key on users (lower(email)) where email is not null;
-- Exactly one Anson row can exist.
create unique index users_one_anson_key on users (kind) where kind = 'anson';

-- The Anson identity cannot be changed by any role: its id, kind, role and password hash are
-- frozen, and no human row can become Anson. Without this, one UPDATE of kind would switch off the
-- CHECKs above.
create function guard_anson_user() returns trigger
language plpgsql
as $$
begin
  if old.kind = 'anson' and (
    new.id is distinct from old.id
    or new.kind is distinct from old.kind
    or new.role is distinct from old.role
    or new.password_hash is distinct from old.password_hash
  ) then
    raise exception 'the Anson user cannot be changed' using errcode = 'restrict_violation';
  end if;
  if old.kind <> 'anson' and new.kind = 'anson' then
    raise exception 'a user cannot become Anson' using errcode = 'restrict_violation';
  end if;
  return new;
end;
$$;

create trigger users_guard_anson
  before update on users
  for each row execute function guard_anson_user();

-- The fixed Anson user (REQ-CMD-12). Its username is reserved by users_username_lower_key.
insert into users (id, kind, username, email, display_name, password_hash, role, is_active)
values (
  '00000000-0000-4000-8000-00000000a501', 'anson', 'anson', null, 'Anson', null, 'user', true
)
on conflict (id) do nothing;

-- ---------------------------------------------------------------------------------------------
-- sessions: only the hash of the token is stored. All times are truncated to the hour by the
-- app (date_trunc('hour', clock)); idle_expires_at advances at most once an hour.
-- ---------------------------------------------------------------------------------------------
create table sessions (
  id uuid primary key default gen_random_uuid(),
  token_hash bytea not null,
  csrf_token text not null,
  user_id uuid not null references users (id),
  created_at timestamptz not null,
  expires_at timestamptz not null,
  idle_expires_at timestamptz not null,
  revoked_at timestamptz,
  constraint sessions_token_hash_len_check check (octet_length(token_hash) = 32)
);

create unique index sessions_token_hash_key on sessions (token_hash);
create index sessions_user_id_idx on sessions (user_id);

-- Anson never logs in: no session or password reset can point at the Anson user.
create function forbid_anson_login() returns trigger
language plpgsql
as $$
begin
  if exists (select 1 from users where id = new.user_id and kind = 'anson') then
    raise exception 'the Anson user cannot have a % row', tg_table_name
      using errcode = 'restrict_violation';
  end if;
  return new;
end;
$$;

create trigger sessions_forbid_anson
  before insert or update on sessions
  for each row execute function forbid_anson_login();

-- ---------------------------------------------------------------------------------------------
-- invites: board_id is a plain nullable uuid here; the Phase 2 migration adds the foreign key.
-- ---------------------------------------------------------------------------------------------
create table invites (
  id uuid primary key default gen_random_uuid(),
  token_hash bytea not null,
  created_by uuid not null references users (id),
  instance_role text not null default 'user',
  board_id uuid,
  board_role text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  used_by uuid references users (id),
  revoked_at timestamptz,
  constraint invites_token_hash_len_check check (octet_length(token_hash) = 32),
  constraint invites_instance_role_check check (instance_role in ('admin', 'user')),
  constraint invites_board_role_check
    check (board_role is null or board_role in ('owner', 'member', 'viewer')),
  constraint invites_board_role_needs_board_check check (board_role is null or board_id is not null)
);

create unique index invites_token_hash_key on invites (token_hash);
create index invites_board_id_idx on invites (board_id);

-- ---------------------------------------------------------------------------------------------
-- password_resets: single-use, admin-created links (hash only).
-- ---------------------------------------------------------------------------------------------
create table password_resets (
  id uuid primary key default gen_random_uuid(),
  token_hash bytea not null,
  user_id uuid not null references users (id),
  created_by uuid not null references users (id),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  constraint password_resets_token_hash_len_check check (octet_length(token_hash) = 32)
);

create unique index password_resets_token_hash_key on password_resets (token_hash);

create trigger password_resets_forbid_anson
  before insert or update on password_resets
  for each row execute function forbid_anson_login();

-- ---------------------------------------------------------------------------------------------
-- instance_settings: key-value (wizard state, voice, retention placeholder).
-- ---------------------------------------------------------------------------------------------
create table instance_settings (
  key text primary key,
  value jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid references users (id),
  constraint instance_settings_key_check check (char_length(key) between 1 and 100)
);

-- ---------------------------------------------------------------------------------------------
-- audit_log: append-only. details holds ids, enums and counts only (validated by the app).
-- board_id is a plain nullable uuid until Phase 2 adds boards.
-- ---------------------------------------------------------------------------------------------
create table audit_log (
  id bigint generated always as identity primary key,
  board_id uuid,
  actor_id uuid references users (id),
  action text not null,
  target_type text not null,
  target_id text,
  details jsonb not null default '{}'::jsonb,
  occurred_at timestamptz not null default now(),
  constraint audit_log_details_object_check check (jsonb_typeof(details) = 'object')
);

create index audit_log_board_id_idx on audit_log (board_id, id);
create index audit_log_action_idx on audit_log (action, id);

-- Backstop for append-only tables: even the owner role cannot change or remove a row without
-- dropping the trigger first. Later migrations attach it to events, model_calls and the others.
create function forbid_update_delete() returns trigger
language plpgsql
as $$
begin
  raise exception '% on % is not allowed: the table is append-only', tg_op, tg_table_name
    using errcode = 'restrict_violation';
end;
$$;

create trigger audit_log_forbid_update_delete
  before update or delete on audit_log
  for each row execute function forbid_update_delete();

-- ---------------------------------------------------------------------------------------------
-- Grants. Default privileges already give anson_app SELECT and INSERT; these are explicit so
-- the file reads the same without them.
-- ---------------------------------------------------------------------------------------------
grant select, insert, update on users to anson_app;
grant select, insert, update on sessions to anson_app;
grant select, insert, update on invites to anson_app;
grant select, insert, update on password_resets to anson_app;
grant select, insert, update on instance_settings to anson_app;
grant select, insert on audit_log to anson_app;
revoke update on audit_log from anson_app;
