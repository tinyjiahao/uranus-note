CREATE TABLE uranus_maintenance_job_targets (
  job_id TEXT NOT NULL REFERENCES uranus_maintenance_jobs(id),
  operation_id TEXT NOT NULL,
  user_id TEXT,
  note_id INTEGER NOT NULL,
  storage TEXT NOT NULL CHECK(storage IN ('remote','local')),
  accepted_revision INTEGER NOT NULL,
  child_job_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','retry_wait','failed','succeeded')),
  completed_at INTEGER,
  error_code TEXT,
  PRIMARY KEY(job_id,note_id)
);
CREATE INDEX uranus_targets_child ON uranus_maintenance_job_targets(child_job_id);
CREATE INDEX uranus_targets_owner ON uranus_maintenance_job_targets(user_id,job_id,note_id);

-- Pre-v13 parents did not persist a fixed target set. Stop them instead of
-- inferring a new set or reporting an empty successful result. Existing child
-- purges remain resumable. A user can explicitly submit a new empty-trash job.
UPDATE uranus_maintenance_jobs SET status='failed', last_error_code='LEGACY_TARGETS_UNAVAILABLE',
  lease_owner=NULL, lease_until=NULL, next_attempt_at=NULL
WHERE kind='empty_trash' AND status<>'succeeded';
