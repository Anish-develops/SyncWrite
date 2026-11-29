-- Allow 'groq' in ai_reviews.provider CHECK constraint
CREATE TABLE IF NOT EXISTS ai_reviews_new (
    id          TEXT PRIMARY KEY,
    project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    file_path   TEXT NOT NULL,
    provider    TEXT NOT NULL CHECK(provider IN ('openai', 'gemini', 'anthropic', 'groq')),
    comments    TEXT NOT NULL DEFAULT '[]',
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO ai_reviews_new (id, project_id, user_id, file_path, provider, comments, created_at)
SELECT id, project_id, user_id, file_path, provider, comments, created_at FROM ai_reviews;

DROP TABLE ai_reviews;
ALTER TABLE ai_reviews_new RENAME TO ai_reviews;

CREATE INDEX IF NOT EXISTS idx_reviews_project ON ai_reviews(project_id, file_path);
