-- For hosts whose disk is wiped on every restart (a free Render instance).

-- Documents and uploads, when FILE_STORE=db. Same keys as the local folder.
create table file_blobs (
  key text primary key,
  body bytea not null,
  bytes integer not null,
  created_at timestamptz not null default now()
);

-- The sample portal server's own state (demo start day, published bids, change notices, scenarios), when
-- FAKE_PORTAL_STATE=db. Without it a restart would restart the demo calendar and shift every sample date.
-- Not part of the product: it belongs to the stand-in portal.
create table fake_portal_state (
  id integer primary key check (id = 1),
  state jsonb not null,
  updated_at timestamptz not null default now()
);
