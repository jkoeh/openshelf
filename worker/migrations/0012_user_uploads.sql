ALTER TABLE owner_uploads ADD COLUMN user_id TEXT REFERENCES users(id);
ALTER TABLE owner_uploads ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private'
  CHECK (visibility IN ('private', 'public'));
UPDATE owner_uploads SET visibility='public' WHERE user_id IS NULL;
ALTER TABLE owner_uploads ADD COLUMN reading_sha256 TEXT;
CREATE INDEX owner_uploads_user ON owner_uploads(user_id, created_at DESC, id DESC);
