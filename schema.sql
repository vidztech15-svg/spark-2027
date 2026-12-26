CREATE TABLE IF NOT EXISTS sparks (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT UNIQUE NOT NULL,
  handle TEXT NOT NULL,
  parent_id TEXT,
  root_id TEXT NOT NULL,
  path TEXT NOT NULL,
  depth INTEGER NOT NULL DEFAULT 0,
  city TEXT NOT NULL,
  country TEXT NOT NULL,
  lat REAL NOT NULL DEFAULT 0,
  lng REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sparks_path ON sparks(path);
CREATE INDEX IF NOT EXISTS idx_sparks_parent ON sparks(parent_id);
CREATE INDEX IF NOT EXISTS idx_sparks_root ON sparks(root_id);