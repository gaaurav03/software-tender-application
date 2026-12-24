-- PRD §1 and §13: recall is measured on a weekly manual sample of raw listings, labelled blind by a person.
create table recall_samples (
  id bigserial primary key,
  created_by uuid not null references users(id),
  created_at timestamptz not null default now(),
  period_from timestamptz not null,
  period_to timestamptz not null,
  closed_at timestamptz,
  closed_by uuid references users(id)
);
create table recall_sample_items (
  sample_id bigint not null references recall_samples(id),
  tender_id uuid not null references tenders(id),
  position int not null,
  -- What the system had decided when the sample was drawn. Hidden from the labeller until the sample closes.
  system_verdict text not null check (system_verdict in ('software','review','rejected')),
  label boolean,                      -- true = software work the company does; null = not labelled yet
  labelled_by uuid references users(id),
  labelled_at timestamptz,
  primary key (sample_id, tender_id)
);
