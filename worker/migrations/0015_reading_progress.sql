CREATE TABLE reading_progress (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title_key TEXT NOT NULL CHECK (length(title_key) BETWEEN 1 AND 512),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  section INTEGER NOT NULL CHECK (section BETWEEN 1 AND 9007199254740991),
  audio_time REAL NOT NULL CHECK (audio_time BETWEEN 0 AND 9007199254740991),
  scroll REAL NOT NULL CHECK (scroll BETWEEN 0 AND 1),
  rendition TEXT,
  build TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, title_key),
  CHECK ((rendition IS NULL AND build IS NULL AND audio_time = 0)
      OR (rendition IS NOT NULL AND build IS NOT NULL))
) WITHOUT ROWID;
