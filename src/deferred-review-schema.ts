export const DEFERRED_REVIEW_MIGRATION = `
CREATE TABLE deferred_review_modes (
  id INTEGER PRIMARY KEY, workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
  beta INTEGER NOT NULL CHECK(beta IN (0,1)), fast_mode INTEGER NOT NULL CHECK(fast_mode IN (0,1)),
  expires_at TEXT, evidence TEXT NOT NULL, recorded_by TEXT NOT NULL, recorded_at TEXT NOT NULL
);
CREATE INDEX deferred_review_modes_latest ON deferred_review_modes(workspace_id,id DESC);
CREATE TABLE deferred_review_shortages (
  id INTEGER PRIMARY KEY, workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
  mode_id INTEGER NOT NULL REFERENCES deferred_review_modes(id), provider TEXT NOT NULL,
  evidence TEXT NOT NULL, expires_at TEXT NOT NULL, recorded_by TEXT NOT NULL, recorded_at TEXT NOT NULL,
  recovered_at TEXT, recovery_evidence TEXT
);
CREATE INDEX deferred_review_shortages_provider ON deferred_review_shortages(workspace_id,provider,id DESC);
CREATE TABLE deferred_reviews (
  id INTEGER PRIMARY KEY, workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
  shortage_id INTEGER NOT NULL REFERENCES deferred_review_shortages(id), provider TEXT NOT NULL,
  repository TEXT NOT NULL, pull INTEGER NOT NULL, task_id INTEGER NOT NULL,
  base_sha TEXT NOT NULL, head_sha TEXT NOT NULL, author_role TEXT NOT NULL, author_model TEXT NOT NULL,
  author_identity TEXT NOT NULL CHECK(json_valid(author_identity)),
  requirement TEXT NOT NULL, responsible TEXT NOT NULL, reason TEXT NOT NULL, alternatives_evidence TEXT NOT NULL,
  reserved_by TEXT NOT NULL, reserved_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('reserved','cancelled','merged','reviewed','closed')),
  merge_sha TEXT, merged_at TEXT, merge_evidence TEXT,
  reviewer TEXT, reviewer_identity TEXT CHECK(reviewer_identity IS NULL OR json_valid(reviewer_identity)), verdict TEXT, read_evidence TEXT,
  followups TEXT, fix_evidence TEXT, fix_verified_by TEXT,
  FOREIGN KEY(workspace_id,task_id) REFERENCES tasks(workspace_id,id)
);
CREATE UNIQUE INDEX deferred_reviews_one_reservation ON deferred_reviews(workspace_id,repository,pull,head_sha,requirement)
  WHERE state <> 'cancelled';
CREATE INDEX deferred_reviews_work_queue ON deferred_reviews(workspace_id,provider,state,merged_at,id);
CREATE TABLE deferred_review_audit (
  id INTEGER PRIMARY KEY, workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
  subject TEXT NOT NULL, subject_id INTEGER NOT NULL, action TEXT NOT NULL,
  actor TEXT NOT NULL, recorded_at TEXT NOT NULL, detail TEXT NOT NULL CHECK(json_valid(detail))
);
CREATE INDEX deferred_review_audit_subject ON deferred_review_audit(workspace_id,subject,subject_id,id);
CREATE TRIGGER deferred_review_audit_no_update BEFORE UPDATE ON deferred_review_audit
BEGIN SELECT RAISE(ABORT,'Deferred review audit is append-only'); END;
CREATE TRIGGER deferred_review_audit_no_delete BEFORE DELETE ON deferred_review_audit
BEGIN SELECT RAISE(ABORT,'Deferred review audit is append-only'); END;
INSERT INTO schema_migrations VALUES(52,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=52;
`;

export const DEFERRED_MERGE_PARENT_MIGRATION = `
ALTER TABLE deferred_reviews ADD COLUMN merged_base_sha TEXT;
ALTER TABLE deferred_reviews ADD COLUMN merged_head_sha TEXT;
INSERT INTO schema_migrations VALUES(53,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=53;
`;
