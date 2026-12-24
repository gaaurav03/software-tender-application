-- PRD §12 "never process the same file hash twice with the same prompt version": keep the answer so a
-- repeat input is served from here instead of paying the provider again. Before this, a repeat call was
-- made and its cost was dropped by the unique index, so the daily cap could be exceeded unseen.
alter table ai_calls add column result jsonb;
alter table ai_calls add column kind text not null default 'free_form';
