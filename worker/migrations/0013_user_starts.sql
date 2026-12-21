ALTER TABLE generation_starts ADD COLUMN user_id TEXT REFERENCES users(id);
CREATE INDEX generation_starts_user_day ON generation_starts(user_id, day);
