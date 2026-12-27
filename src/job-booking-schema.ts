export const JOB_BOOKING_MIGRATION = `
CREATE TABLE job_bookings (
  id TEXT PRIMARY KEY,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id),
  role TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  claim_hash TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('waiting','started','refused')),
  dispatch_pid INTEGER,
  dispatch_start TEXT,
  dispatch_ns TEXT,
  job_id INTEGER REFERENCES jobs(id),
  reason TEXT,
  claim_removed_at INTEGER,
  claim_retry_at INTEGER,
  FOREIGN KEY(workspace_id,role) REFERENCES roles(workspace_id,name)
);
CREATE INDEX job_bookings_waiting ON job_bookings(expires_at) WHERE status='waiting';
CREATE INDEX job_bookings_role ON job_bookings(workspace_id,role,created_at);
CREATE INDEX job_bookings_cleanup ON job_bookings(workspace_id,expires_at) WHERE claim_removed_at IS NULL;
INSERT INTO schema_migrations VALUES(55,strftime('%Y-%m-%dT%H:%M:%fZ','now'));
PRAGMA user_version=55;
`;
