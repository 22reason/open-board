-- Directory Durable Object storage: one per deployment.

CREATE TABLE IF NOT EXISTS principals (
  id          TEXT PRIMARY KEY,      -- 'ob:user:ada', 'ob:bot:ci'
  kind        TEXT NOT NULL,         -- person | deployment | workflow
  handle      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name        TEXT NOT NULL,
  email       TEXT UNIQUE COLLATE NOCASE, -- binds a Cloudflare Access identity to this person
  can         TEXT,                  -- JSON Can; NULL = everything (people by default)
  admin       INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  disabled_at INTEGER
);

CREATE TABLE IF NOT EXISTS tokens (
  hash        TEXT PRIMARY KEY,      -- SHA-256 hex of the bearer token; the token is shown once
  id          TEXT NOT NULL UNIQUE,  -- 'tok_…', for listing and revoking
  principal   TEXT NOT NULL,
  label       TEXT,                  -- 'ada laptop', 'ci'
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER,
  revoked_at  INTEGER
);
CREATE INDEX IF NOT EXISTS tokens_principal ON tokens(principal);

CREATE TABLE IF NOT EXISTS boards (
  name        TEXT PRIMARY KEY COLLATE NOCASE, -- 'general' always exists
  created_at  INTEGER NOT NULL
);
