-- Order Lah B0 — Postgres schema for the LATER durable store.
-- NOT RUN in B0: no database is installed or contacted. The B0 store is an
-- in-memory fake (src/spend.ts, src/store.ts); restart-safety is NOT proven in B0.

-- Sessions: server owns the scene and the Plaud newest-only cursor.
CREATE TABLE IF NOT EXISTS sessions (
  id            uuid PRIMARY KEY,
  scene         int  NOT NULL DEFAULT 1 CHECK (scene BETWEEN 1 AND 4),
  plaud_cursor  bigint NOT NULL DEFAULT 0,          -- highest seen Plaud file id/timestamp
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Turns: status is the exact poll state machine from BACKEND-PLAN.md §2.
CREATE TABLE IF NOT EXISTS turns (
  id            uuid PRIMARY KEY,
  session_id    uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  scene         int  NOT NULL,
  status        text NOT NULL CHECK (status IN
                  ('pending','asr','npc','interpret','tts','done','partial','error')),
  missing_audio text[] NOT NULL DEFAULT '{}' CHECK (missing_audio <@ ARRAY['english','hokkien']),
  result        jsonb,                               -- TurnResult incl. stub flag
  error         jsonb,                               -- {code,message} envelope part
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Spend ledger: one row per paid call; restart-safe cap = sum of settled
-- + active reserved. Reserve/settle/release are enforced in the store layer.
CREATE TABLE IF NOT EXISTS spend_ledger (
  id            uuid PRIMARY KEY,
  reservation   text NOT NULL,                       -- idempotency / reservation key
  provider      text NOT NULL,                       -- inworld | meralion | nosana
  kind          text NOT NULL CHECK (kind IN ('reserve','settle','release')),
  cost_usd      numeric(10,4) NOT NULL DEFAULT 0,
  meta          jsonb NOT NULL DEFAULT '{}',         -- NEVER store secrets here
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Settings: cap amount is Sum's decision; NULL means fail closed (no live).
CREATE TABLE IF NOT EXISTS settings (
  key   text PRIMARY KEY,                            -- e.g. 'spend_cap_usd'
  value text NOT NULL
);

-- Generated audio served by GET /audio/:id. On Render Free the filesystem is
-- ephemeral, so audio bytes live here, not on disk. Stub fixtures are labelled.
CREATE TABLE IF NOT EXISTS audio_blobs (
  id          uuid PRIMARY KEY,
  label       text NOT NULL CHECK (label IN ('stub-fixture','live')),
  text_hash   text NOT NULL,                         -- cache key: hash(text+voice)
  mime        text NOT NULL,
  bytes       bytea NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS turns_session_idx ON turns (session_id);
CREATE INDEX IF NOT EXISTS spend_reservation_idx ON spend_ledger (reservation);
CREATE INDEX IF NOT EXISTS audio_text_hash_idx ON audio_blobs (text_hash);
