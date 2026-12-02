-- Voxee sharing database (Cloudflare D1)

CREATE TABLE IF NOT EXISTS users (
  id         TEXT PRIMARY KEY,
  token_hash TEXT UNIQUE NOT NULL,          -- SHA-256 of the browser's secret key
  name       TEXT UNIQUE COLLATE NOCASE NOT NULL,
  role       TEXT NOT NULL DEFAULT 'user', -- user | moderator | admin
  banned     INTEGER NOT NULL DEFAULT 0,
  ip_hash    TEXT,                         -- only used to rate-limit new names
  created    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id       TEXT PRIMARY KEY,
  user_id  TEXT NOT NULL,
  title    TEXT NOT NULL,
  code     TEXT NOT NULL,
  thumb    BLOB,
  remix_of TEXT,
  loves    INTEGER NOT NULL DEFAULT 0,
  views    INTEGER NOT NULL DEFAULT 0,
  hidden   INTEGER NOT NULL DEFAULT 0,
  created  INTEGER NOT NULL,
  updated  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS projects_new   ON projects(hidden, created DESC);
CREATE INDEX IF NOT EXISTS projects_loved ON projects(hidden, loves DESC);
CREATE INDEX IF NOT EXISTS projects_user  ON projects(user_id, created DESC);

CREATE TABLE IF NOT EXISTS loves (
  user_id    TEXT NOT NULL,
  project_id TEXT NOT NULL,
  PRIMARY KEY (user_id, project_id)
);

CREATE TABLE IF NOT EXISTS reports (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  reason     TEXT NOT NULL,
  created    INTEGER NOT NULL,
  resolved   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS reports_open ON reports(resolved, created DESC);

-- every moderator / admin action, so the team can see who did what
CREATE TABLE IF NOT EXISTS modlog (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  mod_id  TEXT NOT NULL,
  action  TEXT NOT NULL,
  target  TEXT NOT NULL,
  created INTEGER NOT NULL
);

-- uploaded .glb models (the files live in KV, keyed by their SHA-256)
CREATE TABLE IF NOT EXISTS uploads (
  hash    TEXT NOT NULL,
  user_id TEXT NOT NULL,
  size    INTEGER NOT NULL,
  created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS uploads_user ON uploads(user_id, created DESC);
