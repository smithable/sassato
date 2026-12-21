export const STANDING_GRANT_MIGRATION = `
CREATE TABLE standing_grants (
  id INTEGER PRIMARY KEY, workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
  human TEXT NOT NULL, relay TEXT NOT NULL, scope TEXT NOT NULL CHECK(json_valid(scope)),
  previewed_by TEXT NOT NULL, previewed_at TEXT NOT NULL,
  issued_at TEXT, source_entry INTEGER UNIQUE REFERENCES said(id), source_question INTEGER REFERENCES questions(id),
  revoked_at TEXT, revoked_by TEXT,
  CHECK((source_entry IS NULL) = (source_question IS NULL)),
  CHECK(issued_at IS NOT NULL OR source_entry IS NULL),
  CHECK((revoked_at IS NULL) = (revoked_by IS NULL))
);
CREATE INDEX standing_grants_workspace ON standing_grants(workspace_id,id DESC);
CREATE TRIGGER standing_grant_scope_fixed BEFORE UPDATE ON standing_grants WHEN NOT (
  NEW.id IS OLD.id AND NEW.workspace_id IS OLD.workspace_id AND NEW.human IS OLD.human
  AND NEW.relay IS OLD.relay AND NEW.scope IS OLD.scope
  AND NEW.previewed_by IS OLD.previewed_by AND NEW.previewed_at IS OLD.previewed_at
  AND ((OLD.issued_at IS NULL AND OLD.revoked_at IS NULL AND NEW.issued_at IS NOT NULL AND NEW.revoked_at IS NULL)
    OR (NEW.issued_at IS OLD.issued_at AND NEW.source_entry IS OLD.source_entry AND NEW.source_question IS OLD.source_question
      AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL))
) BEGIN SELECT RAISE(ABORT,'Standing grant scope and history are immutable'); END;
CREATE TRIGGER standing_grant_no_delete BEFORE DELETE ON standing_grants
BEGIN SELECT RAISE(ABORT,'Standing grants are retained'); END;
CREATE TABLE standing_grant_uses (
  id INTEGER PRIMARY KEY, grant_id INTEGER NOT NULL REFERENCES standing_grants(id),
  action_index INTEGER NOT NULL, request_digest TEXT NOT NULL,
  pid INTEGER NOT NULL, process_identity TEXT NOT NULL, reserved_at TEXT NOT NULL,
  started_at TEXT, finished_at TEXT,
  outcome TEXT CHECK(outcome IN ('failed','succeeded')),
  CHECK((outcome IS NULL) = (finished_at IS NULL))
);
CREATE UNIQUE INDEX standing_grant_one_inflight ON standing_grant_uses(grant_id) WHERE finished_at IS NULL;
CREATE INDEX standing_grant_uses_history ON standing_grant_uses(grant_id,id DESC);
CREATE TRIGGER standing_grant_use_history BEFORE UPDATE ON standing_grant_uses WHEN NOT (
  NEW.id IS OLD.id AND NEW.grant_id IS OLD.grant_id AND NEW.action_index IS OLD.action_index
  AND NEW.request_digest IS OLD.request_digest AND NEW.pid IS OLD.pid AND NEW.process_identity IS OLD.process_identity
  AND NEW.reserved_at IS OLD.reserved_at AND OLD.finished_at IS NULL
  AND ((OLD.started_at IS NULL AND NEW.started_at IS NOT NULL AND NEW.finished_at IS NULL)
    OR (NEW.started_at IS OLD.started_at AND NEW.finished_at IS NOT NULL))
) BEGIN SELECT RAISE(ABORT,'Standing grant use history is immutable'); END;
CREATE TRIGGER standing_grant_use_no_delete BEFORE DELETE ON standing_grant_uses
BEGIN SELECT RAISE(ABORT,'Standing grant uses are retained'); END;
CREATE TABLE standing_install_reviews (
  id INTEGER PRIMARY KEY, workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
  task INTEGER NOT NULL, review_event INTEGER NOT NULL UNIQUE, reviewer TEXT NOT NULL,
  repository TEXT NOT NULL, pull INTEGER NOT NULL, head TEXT NOT NULL, tree TEXT NOT NULL,
  baseline_commit TEXT NOT NULL, baseline_build TEXT NOT NULL, replay_build TEXT NOT NULL, replay_config TEXT NOT NULL,
  FOREIGN KEY(workspace_id,task) REFERENCES tasks(workspace_id,id)
);
CREATE TRIGGER standing_install_review_fixed BEFORE UPDATE ON standing_install_reviews
BEGIN SELECT RAISE(ABORT,'Install review receipts are immutable'); END;
CREATE TRIGGER standing_install_review_retained BEFORE DELETE ON standing_install_reviews
BEGIN SELECT RAISE(ABORT,'Install review receipts are retained'); END;
CREATE TABLE standing_install_uses (
  use_id INTEGER PRIMARY KEY REFERENCES standing_grant_uses(id), receipt INTEGER NOT NULL REFERENCES standing_install_reviews(id),
  checkout TEXT NOT NULL, merge_commit TEXT NOT NULL, ci_run INTEGER NOT NULL,
  child_pid INTEGER, child_identity TEXT, switching_at TEXT,
  CHECK((child_pid IS NULL) = (child_identity IS NULL)),
  CHECK(switching_at IS NULL OR child_pid IS NOT NULL)
);
CREATE TRIGGER standing_install_use_fixed BEFORE UPDATE ON standing_install_uses WHEN NOT (
  NEW.use_id IS OLD.use_id AND NEW.receipt IS OLD.receipt AND NEW.checkout IS OLD.checkout
  AND NEW.merge_commit IS OLD.merge_commit AND NEW.ci_run IS OLD.ci_run AND OLD.switching_at IS NULL
  AND ((OLD.child_pid IS NULL AND NEW.child_pid IS NOT NULL AND NEW.switching_at IS NULL)
    OR (NEW.child_pid IS OLD.child_pid AND NEW.child_identity IS OLD.child_identity AND NEW.switching_at IS NOT NULL))
) BEGIN SELECT RAISE(ABORT,'Install use identity is immutable'); END;
CREATE TRIGGER standing_install_use_retained BEFORE DELETE ON standing_install_uses
BEGIN SELECT RAISE(ABORT,'Install uses are retained'); END;
INSERT INTO schema_migrations VALUES(54,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=54;
`;
