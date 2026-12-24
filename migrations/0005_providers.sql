-- 0005: model providers and tier mapping (P3-04, design 3.2 and 9.7, REQ-PROV-01, 04, 10).
--
-- The runner runs this file in one transaction as the owner role.
--
-- Provider secrets and header values are stored only as bytea (AES-256-GCM, written by the app with
-- the key from secrets.json, REQ-PROV-10). No plaintext secret column exists; a schema test asserts
-- it. NULL means "not set". A stored value must have the envelope of design 9.6, ASCII
-- v1:<iv b64>:<ciphertext b64>:<tag b64> (at least 49 bytes), so a raw key is refused.
--
-- Neither table has a DELETE grant: a provider is archived (archived_at), and a tier row is
-- overwritten. A tier keeps its provider through ON DELETE RESTRICT, so even the owner role cannot
-- remove a provider that a tier uses. There are no seed rows: the setup flow creates the providers
-- and the three tier rows.

-- ---------------------------------------------------------------------------------------------
-- model_providers. kind is 'llm' for chat and Responses calls and 'transcription' for the voice
-- server mode (9.8); the tiers only use 'llm' providers (enforced by trigger below). api_format is
-- required for both kinds; the transcription client ignores it.
-- ---------------------------------------------------------------------------------------------
create table model_providers (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  kind text not null,
  api_format text not null,
  base_url text not null,
  path text not null,
  auth_header text not null default 'Authorization',
  -- Empty means the raw key is sent without a scheme.
  auth_scheme text not null default 'Bearer',
  secret_enc bytea,
  -- JSON object of header name to value, encrypted as one blob.
  extra_headers_enc bytea,
  extra_body jsonb not null default '{}'::jsonb,
  omit_fields text[] not null default '{}'::text[],
  stream_format text not null default 'auto',
  timeout_ms int not null default 120000,
  max_retries int not null default 2,
  -- Empty or null means earlier reasoning text is not sent back on Chat Completions (REQ-PROV-06).
  reasoning_passback_field text,
  -- Last test result (toolCallsReliable, jsonSchemaMode, streaming); '{}' until the first test.
  capabilities jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  archived_at timestamptz,
  constraint model_providers_name_unique unique (name),
  constraint model_providers_name_check check (char_length(name) between 1 and 100),
  constraint model_providers_kind_check check (kind in ('llm', 'transcription')),
  constraint model_providers_api_format_check check (api_format in ('responses', 'chat_completions')),
  constraint model_providers_base_url_check
    check (
      char_length(base_url) between 8 and 2048
      and base_url ~ '^https?://[^[:space:]]+$'
      -- No credentials in plain columns: no user:password@, no query string and no fragment.
      and base_url !~ '^https?://[^/]*@'
      and base_url !~ '[?#]'
    ),
  constraint model_providers_path_check
    check (
      char_length(path) <= 500
      and (path = '' or path ~ '^/[^[:space:]]*$')
      -- A query string is allowed (Azure OpenAI needs ?api-version=...) but not a credential-like
      -- parameter name such as key, api-key, token, signature, sig, auth*, secret, password, code.
      and path !~ '#'
      and path !~* '[?&]([^=&]*(key|token|secret|passw|pwd|signature|auth|credential)[^=&]*|sig|code)='
    ),
  -- An HTTP token (RFC 9110): the name of a request header.
  constraint model_providers_auth_header_check
    check (auth_header ~ '^[A-Za-z0-9!#$%&''*+.^_`|~-]{1,100}$'),
  constraint model_providers_auth_scheme_check
    check (auth_scheme ~ '^[A-Za-z0-9!#$%&''*+.^_`|~-]{0,50}$'),
  constraint model_providers_secret_enc_check
    check (
      secret_enc is null
      or (octet_length(secret_enc) between 49 and 65536 and substring(secret_enc from 1 for 3) = '\x76313a')
    ),
  constraint model_providers_extra_headers_enc_check
    check (
      extra_headers_enc is null
      or (
        octet_length(extra_headers_enc) between 49 and 65536
        and substring(extra_headers_enc from 1 for 3) = '\x76313a'
      )
    ),
  -- extra_body and capabilities are plain, non-secret columns (secrets go to the _enc columns).
  constraint model_providers_extra_body_check
    check (jsonb_typeof(extra_body) = 'object' and octet_length(extra_body::text) <= 65536),
  constraint model_providers_omit_fields_check
    check (cardinality(omit_fields) <= 100 and array_position(omit_fields, null) is null),
  constraint model_providers_stream_format_check
    check (stream_format in ('auto', 'sse', 'ndjson', 'off')),
  constraint model_providers_timeout_ms_check check (timeout_ms between 1000 and 3600000),
  constraint model_providers_max_retries_check check (max_retries between 0 and 10),
  constraint model_providers_reasoning_passback_field_check
    check (reasoning_passback_field is null or char_length(reasoning_passback_field) <= 100),
  constraint model_providers_capabilities_check
    check (jsonb_typeof(capabilities) = 'object' and octet_length(capabilities::text) <= 65536)
);

-- ---------------------------------------------------------------------------------------------
-- model_tiers: triage, writer and planner each map to one provider and model. Default efforts
-- (triage none, writer low, planner medium) are applied by the app, not by the table.
-- reasoning_effort_supported is per tier, not per provider (REQ-PROV-04 3): null until tested,
-- false after a 4xx that names reasoning_effort. detected_context is a lower bound ("at least N")
-- set by the context probe, never a truncated count (9.7 item 5).
-- ---------------------------------------------------------------------------------------------
create table model_tiers (
  tier text primary key,
  provider_id uuid not null,
  model text not null,
  reasoning_effort text not null,
  max_output_tokens int not null,
  context_window int not null default 32768,
  json_schema_mode text,
  detected_context int,
  reasoning_effort_supported boolean,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint model_tiers_provider_id_fkey
    foreign key (provider_id) references model_providers (id) on delete restrict,
  constraint model_tiers_tier_check check (tier in ('triage', 'writer', 'planner')),
  constraint model_tiers_model_check check (char_length(model) between 1 and 200),
  constraint model_tiers_reasoning_effort_check
    check (reasoning_effort in ('none', 'low', 'medium', 'high')),
  constraint model_tiers_max_output_tokens_check check (max_output_tokens between 1 and 1000000),
  constraint model_tiers_context_window_check check (context_window between 1024 and 10000000),
  constraint model_tiers_json_schema_mode_check
    check (json_schema_mode is null or json_schema_mode in ('native', 'prompt_only')),
  constraint model_tiers_detected_context_check
    check (detected_context is null or detected_context between 1 and 10000000)
);

-- ---------------------------------------------------------------------------------------------
-- Tiers call chat models: a tier can only point at an 'llm' provider that is not archived, and a
-- provider that a tier uses cannot become a transcription provider or be archived. A foreign key
-- cannot test another column, so these are triggers.
--
-- Locking: a foreign key insert takes only FOR KEY SHARE, which does not conflict with an UPDATE
-- of kind or archived_at (FOR NO KEY UPDATE), so without more the two sides could both commit. The
-- tier trigger therefore reads the provider with FOR SHARE (a plain select into, not inside
-- EXISTS, where the planner can skip the lock), and the provider trigger takes FOR NO KEY UPDATE
-- on its own row before it looks for tiers. Either order, the second transaction waits for the
-- first, then sees its committed state and fails with check_violation.
-- ---------------------------------------------------------------------------------------------
create function model_tiers_require_llm_provider() returns trigger
language plpgsql
as $$
declare
  provider_kind text;
  provider_archived timestamptz;
begin
  -- A null or unknown provider_id is left to the NOT NULL and foreign key constraints.
  select kind, archived_at into provider_kind, provider_archived
    from model_providers where id = new.provider_id for share;
  if found and provider_kind <> 'llm' then
    raise exception 'a model tier needs a provider of kind llm' using errcode = 'check_violation';
  end if;
  if found and provider_archived is not null then
    raise exception 'a model tier cannot use an archived provider' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger model_tiers_require_llm_provider
  before insert or update of provider_id on model_tiers
  for each row execute function model_tiers_require_llm_provider();

create function model_providers_keep_usable_when_mapped() returns trigger
language plpgsql
as $$
begin
  if new.kind <> 'llm' or (new.archived_at is not null and old.archived_at is null) then
    -- Wait for a concurrent tier insert (FOR SHARE) to commit or roll back, then look.
    perform 1 from model_providers where id = new.id for no key update;
    if exists (select 1 from model_tiers where provider_id = new.id) then
      raise exception 'a provider that a model tier uses must stay of kind llm and unarchived'
        using errcode = 'check_violation';
    end if;
  end if;
  return new;
end;
$$;

create trigger model_providers_keep_usable_when_mapped
  before update of kind, archived_at on model_providers
  for each row execute function model_providers_keep_usable_when_mapped();

-- ---------------------------------------------------------------------------------------------
-- Grants. Default privileges give anson_app SELECT and INSERT; these are explicit so the file
-- reads the same without them. UPDATE covers archiving and editing a provider and overwriting a
-- tier. Nothing grants DELETE or TRUNCATE.
-- ---------------------------------------------------------------------------------------------
grant select, insert, update on model_providers, model_tiers to anson_app;
