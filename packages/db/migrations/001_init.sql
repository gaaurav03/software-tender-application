-- Software Tender Finder: initial schema (PRD §6).
-- Current state of each tender lives in one row; every earlier version is kept.

create extension if not exists pgcrypto;
create extension if not exists pg_trgm;

-- Append-only guard used by tender_versions, decisions and audit_log.
create or replace function forbid_change() returns trigger language plpgsql as $$
begin
  raise exception '% is append-only', tg_table_name;
end $$;

create table users (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  email text not null unique,
  phone text unique check (phone ~ '^\+[1-9][0-9]{7,14}$'), -- international format
  role text not null check (role in ('admin','reviewer','member')),
  alert_prefs jsonb not null default '{"instant":true,"digest":true,"reminders":true}',
  quiet_start text not null default '21:00',
  quiet_end text not null default '08:00',
  whatsapp_consent boolean not null default false,
  whatsapp_opted_out_at timestamptz,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table sources (
  id text primary key,
  name text not null,
  type text not null,               -- 'portal' | 'manual' | 'email'
  base_url text,
  status text not null default 'disabled' check (status in ('active','paused','disabled')),
  paused_reason text,
  check_intervals jsonb not null default '{}',
  request_limits jsonb not null default '{}',
  health_limits jsonb not null default '{}',
  policy_review jsonb,              -- {reviewedOn, reviewer, decision: 'allowed'|'not_allowed', notes}
  consecutive_failures int not null default 0,
  last_success_at timestamptz,
  last_failure_at timestamptz,
  last_error text,
  last_new_tender_at timestamptz,
  last_portal_total int,
  next_run_at timestamptz,
  created_at timestamptz not null default now(),
  -- A source cannot be enabled without a policy review that allows it.
  constraint enabled_needs_policy check (status <> 'active' or (policy_review ->> 'decision') = 'allowed')
);

create table source_runs (
  id bigserial primary key,
  source_id text not null references sources(id),
  check_type text not null,          -- fast | keyword | nightly | catchup | recheck | manual
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  status text not null check (status in ('running','succeeded','failed','skipped')),
  pages int not null default 0,
  rows int not null default 0,
  new_count int not null default 0,
  changed_count int not null default 0,
  rejected_count int not null default 0,
  duration_ms int,
  portal_total int,
  warnings jsonb not null default '[]',
  error text
);
create index on source_runs (source_id, started_at desc);

create table raw_pages (
  id bigserial primary key,
  source_id text not null references sources(id),
  run_id bigint references source_runs(id),
  url text not null,
  fetched_at timestamptz not null default now(),
  status_code int not null,
  content_hash text not null,
  storage_key text not null,
  bytes int not null
);
create index on raw_pages (fetched_at); -- cleanup after 90 days

create table tenders (
  id uuid primary key default gen_random_uuid(),
  tender_number text not null,
  tender_number_norm text not null,
  title text not null,
  title_en text,                      -- English translation when the original is not English
  buyer text not null,
  buyer_norm text not null,
  department text,
  state text,
  bid_type text,                      -- service | product | custom | boq
  value_paise bigint,
  value_text text,
  deposit_paise bigint,
  deposit_text text,
  published_at timestamptz,
  start_at timestamptz,
  closing_at timestamptz,
  closing_time_stated boolean not null default true,
  closing_conflict boolean not null default false,
  opening_at timestamptz,
  prebid_at timestamptz,
  query_deadline_at timestamptz,
  portal_status text not null default 'unknown' check (portal_status in ('upcoming','open','closed','under_evaluation','awarded','cancelled','unknown')),
  team_status text not null default 'new' check (team_status in ('new','reviewing','interested','preparing','ready_for_approval','approved','submitted','won','lost','skipped','missed')),
  assignee_id uuid references users(id),
  work_type text,
  work_type_confidence numeric(3,2),
  pipeline_stage text not null default 'listed', -- listed | classified | documents | read | assessed | rejected | review
  is_reverse_auction boolean not null default false,
  is_limited boolean not null default false,
  parent_tender_id uuid references tenders(id),  -- reverse auction → original bid; retender → old tender
  relation text,                                 -- 'reverse_auction' | 'retender' | 'reissue'
  portal_url text,
  submission_ref text,
  submitted_at timestamptz,
  latest_assessment_id uuid,
  score int,
  alert_level text,
  eligibility text,
  added_by uuid references users(id),
  quiet_import boolean not null default false,
  flags jsonb not null default '{}',
  last_checked_at timestamptz,
  version int not null default 1,
  first_seen_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  search tsvector generated always as (
    to_tsvector('simple', coalesce(tender_number,'') || ' ' || coalesce(title,'') || ' ' || coalesce(title_en,'') || ' ' || coalesce(buyer,''))
  ) stored
);
create index on tenders (tender_number_norm, buyer_norm);
create index on tenders (closing_at);
create index on tenders (first_seen_at desc);
create index on tenders (team_status);
create index on tenders (score desc nulls last);
create index on tenders using gin (search);
create index on tenders using gin (title gin_trgm_ops);

create table tender_sightings (
  id bigserial primary key,
  tender_id uuid not null references tenders(id),
  source_id text not null references sources(id),
  source_ref text not null,
  url text,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  last_hash text,
  doc_urls jsonb not null default '[]',   -- [{url, kind}] bid document and change notices
  last_listing jsonb,
  unique (source_id, source_ref)
);
create index on tender_sightings (tender_id);

create table tender_versions (
  id bigserial primary key,
  tender_id uuid not null references tenders(id),
  version int not null,
  changes jsonb not null,             -- [{field, old, new}]
  seen_at timestamptz not null default now(),
  reason text not null,               -- listing_update | corrigendum | document_read | fact_correction | team | merge
  actor_id uuid references users(id),
  unique (tender_id, version)
);
create trigger tender_versions_append_only before update or delete on tender_versions for each row execute function forbid_change();

create table documents (
  id uuid primary key default gen_random_uuid(),
  tender_id uuid not null references tenders(id),
  kind text not null,                 -- bid | corrigendum | attachment | upload
  file_name text not null,
  url text,
  hash text,
  size_bytes int,
  pages int,
  mime text,
  storage_key text,
  read_status text not null default 'pending' check (read_status in ('pending','downloading','reading','read','failed','needs_manual')),
  error text,
  uploaded_by uuid references users(id),
  created_at timestamptz not null default now(),
  read_at timestamptz,
  unique (tender_id, hash)
);
create index on documents (tender_id);

create table document_pages (
  document_id uuid not null references documents(id),
  page int not null,
  text text not null,
  method text not null default 'text', -- text | ocr
  search tsvector generated always as (to_tsvector('simple', text)) stored,
  primary key (document_id, page)
);
create index on document_pages using gin (search);

create table facts (
  id uuid primary key default gen_random_uuid(),
  tender_id uuid not null references tenders(id),
  document_id uuid references documents(id),
  field text not null,
  value jsonb,                        -- typed value; null = unknown
  display text,                       -- human form, e.g. "₹1,90,000"
  raw_text text,
  page int,
  quote text,
  confidence numeric(3,2),
  method text not null,               -- code | ai | person | listing | change_notice
  certainty text not null default 'certain' check (certainty in ('certain','needs_checking','conflict')),
  source_rank int not null default 4, -- 1 change notice .. 5 data provider (PRD §8 "Which source wins")
  superseded_by uuid references facts(id),
  corrected_by uuid references users(id),
  correction_reason text,
  needs_reconfirmation boolean not null default false,
  flags jsonb not null default '[]',
  created_at timestamptz not null default now()
);
create unique index facts_one_current on facts (tender_id, field) where superseded_by is null;

create table company_profiles (
  id uuid primary key default gen_random_uuid(),
  version int not null unique,
  data jsonb not null,
  active_from timestamptz not null default now(),
  created_by uuid references users(id),
  note text
);

create table rules_versions (
  id uuid primary key default gen_random_uuid(),
  version int not null unique,
  data jsonb not null,
  created_at timestamptz not null default now(),
  created_by uuid references users(id),
  note text
);

create table assessments (
  id uuid primary key default gen_random_uuid(),
  tender_id uuid not null references tenders(id),
  tender_version int not null,
  profile_version int not null,
  rules_version int not null,
  work_type text not null,
  work_type_confidence numeric(3,2),
  work_type_status text not null,     -- score | reject | review
  classification jsonb not null,
  eligibility jsonb,
  score_parts jsonb,
  total int,
  points_before_time_left int,
  alert_level text not null,
  reasons jsonb not null default '[]',
  unknowns jsonb not null default '[]',
  created_at timestamptz not null default now()
);
create index on assessments (tender_id, created_at desc);
alter table tenders add constraint tenders_latest_assessment_fk foreign key (latest_assessment_id) references assessments(id);

create table decisions (
  id bigserial primary key,
  tender_id uuid not null references tenders(id),
  from_status text not null,
  to_status text not null,
  reason text,
  user_id uuid references users(id),
  channel text not null check (channel in ('dashboard','whatsapp','system')),
  created_at timestamptz not null default now()
);
create index on decisions (tender_id, created_at);
create trigger decisions_append_only before update or delete on decisions for each row execute function forbid_change();

create table checklist_items (
  id uuid primary key default gen_random_uuid(),
  tender_id uuid not null references tenders(id),
  title text not null,
  origin text not null check (origin in ('tender','standing','person')),
  source_fact_id uuid references facts(id),
  source_page int,
  source_document_id uuid references documents(id),
  required boolean not null default true,
  assignee_id uuid references users(id),
  due_at timestamptz,
  expires_on date,
  state text not null default 'todo' check (state in ('todo','done','waived','no_longer_listed')),
  waive_reason text,
  file_link text,
  sort int not null default 0,
  version int not null default 1,
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index on checklist_items (tender_id);

create table reminders (
  id uuid primary key default gen_random_uuid(),
  tender_id uuid not null references tenders(id),
  type text not null,
  due_at timestamptz not null,
  tender_version int not null,
  audience text not null,
  state text not null default 'pending' check (state in ('pending','sent','cancelled','skipped')),
  created_at timestamptz not null default now(),
  handled_at timestamptz,
  note text,
  unique (tender_id, type, due_at)
);
create index on reminders (state, due_at);

create table messages (
  id uuid primary key default gen_random_uuid(),
  recipient_id uuid references users(id),
  tender_id uuid references tenders(id),
  type text not null,                 -- new_tender | alert_update | digest | reminder | date_changed | cancelled | no_decision | assignment | source_failure | checklist | reply | summary
  channel text not null check (channel in ('whatsapp','email')),
  send_key text not null unique,
  template text,
  body jsonb not null,                -- {text, buttons:[{id,title}]}
  not_before timestamptz not null default now(),
  provider_id text,
  state text not null default 'queued' check (state in ('queued','sending','accepted','delivered','read','failed','uncertain','held','cancelled')),
  attempts int not null default 0,
  error text,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  delivered_at timestamptz,
  fallback_of uuid references messages(id)
);
create index on messages (state, not_before);
create index on messages (recipient_id, created_at desc);
create index on messages (tender_id);

create table inbound_messages (
  id bigserial primary key,
  provider_message_id text not null unique,
  sender text not null,
  user_id uuid references users(id),
  content jsonb not null,
  received_at timestamptz not null default now(),
  handled_at timestamptz,
  result text
);

create table feedback (
  id bigserial primary key,
  tender_id uuid not null references tenders(id),
  user_id uuid references users(id),
  relevant boolean not null,
  reason text,
  corrected_work_type text,
  assessment_id uuid references assessments(id),
  channel text not null default 'dashboard',
  created_at timestamptz not null default now()
);

create table comments (
  id bigserial primary key,
  tender_id uuid not null references tenders(id),
  user_id uuid not null references users(id),
  body text not null check (length(body) between 1 and 4000),
  created_at timestamptz not null default now()
);

create table review_items (
  id uuid primary key default gen_random_uuid(),
  tender_id uuid not null references tenders(id),
  kind text not null check (kind in ('unsure_work_type','unreadable_document','conflict','possible_duplicate','needs_checking')),
  detail jsonb not null default '{}',
  state text not null default 'open' check (state in ('open','resolved')),
  resolution text,
  resolved_by uuid references users(id),
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
create unique index review_one_open on review_items (tender_id, kind) where state = 'open';

create table ai_calls (
  id bigserial primary key,
  tender_id uuid references tenders(id),
  document_id uuid references documents(id),
  provider text not null,
  model text not null,
  prompt_version text not null,
  input_hash text not null,
  input_tokens int not null default 0,
  output_tokens int not null default 0,
  cost_paise bigint not null default 0,
  ok boolean not null,
  error text,
  created_at timestamptz not null default now()
);
create index on ai_calls (created_at);
create unique index ai_calls_cache on ai_calls (input_hash, prompt_version) where ok;

create table settings (
  key text primary key,
  value jsonb not null,
  updated_by uuid references users(id),
  updated_at timestamptz not null default now()
);

create table audit_log (
  id bigserial primary key,
  user_id uuid references users(id),
  action text not null,
  record_type text not null,
  record_id text,
  before jsonb,
  after jsonb,
  created_at timestamptz not null default now()
);
create trigger audit_log_append_only before update or delete on audit_log for each row execute function forbid_change();

create table sweep_checks (
  id bigserial primary key,
  portal text not null,
  day date not null,
  user_id uuid references users(id),
  found int not null default 0,
  note text,
  created_at timestamptz not null default now(),
  unique (portal, day)
);

create table tender_followers (
  tender_id uuid not null references tenders(id),
  user_id uuid not null references users(id),
  reason text not null,               -- assignee | decided | commented | added
  created_at timestamptz not null default now(),
  primary key (tender_id, user_id)
);
