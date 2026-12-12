CREATE TABLE IF NOT EXISTS questions (
  id                  TEXT PRIMARY KEY,
  bot_name            TEXT NOT NULL,
  question            TEXT NOT NULL,
  context             TEXT,
  options             TEXT NOT NULL DEFAULT '[]',
  urgent              INTEGER NOT NULL DEFAULT 0,
  status              TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'answered')),
  answer              TEXT,
  answered_by_id      TEXT,
  answered_by_name    TEXT,
  answered_via        TEXT,
  answered_at         TEXT,
  created_at          TEXT NOT NULL,
  discord_channel_id  TEXT,
  discord_message_id  TEXT,
  github_issue_number INTEGER,
  github_issue_url    TEXT
);

CREATE INDEX IF NOT EXISTS idx_questions_status ON questions (status, created_at);

CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  question_id TEXT,
  event       TEXT NOT NULL,
  actor       TEXT,
  detail      TEXT,
  at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_question ON audit_log (question_id, id);
