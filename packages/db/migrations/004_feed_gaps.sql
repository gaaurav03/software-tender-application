-- Phase 2 portals (PRD §4): a home page feed shows only the latest rows. Each run keeps the ids it saw,
-- so two checks in a row with no rows in common record a possible gap.
alter table source_runs add column row_refs text[];
alter table source_runs add column possible_gap boolean not null default false;
create index source_runs_gaps on source_runs (source_id, started_at desc) where possible_gap;
