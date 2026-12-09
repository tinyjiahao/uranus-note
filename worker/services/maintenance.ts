import { requireLocalProtocol } from "./localMetadata";
import { ApiError } from "../lib/http";
import { randomId, requestHash } from "../lib/crypto";
import { existingOperation, validateOperationId } from "./operations";
import type { AccountSession } from "./accountSessions";
import { businessWrite } from "./businessWrite";
import { getNote } from "./notes";

export async function queueHardDelete(db: D1Database, noteId: number, input: { operation_id: string; expected_revision: number }, session?: AccountSession, protocol?: string) {
  validateOperationId(input.operation_id);
  const hash = await requestHash("DELETE", `/api/notes/${noteId}?hard=1`, input);
  const replay = await existingOperation(db, input.operation_id, hash, session?.user.id ?? null);
  if (replay?.status === "succeeded" && replay.result_id) return acceptance(db,input.operation_id,replay.result_id);
  if (replay) throw new ApiError(replay.status === "pending" ? 202 : 409, replay.result_code ?? "PURGE_FAILED", "清除操作未完成");
  if ((await getNote(db, noteId, session)).storage === "local") requireLocalProtocol(protocol);
  const jobId = randomId();
  const now = Date.now();
  await businessWrite(db, session, [
    db.prepare("INSERT INTO uranus_operations(operation_id, scope, request_hash, status, created_at, expires_at, user_id) VALUES (?, 'note.purge', ?, 'pending', ?, ?, ?)").bind(input.operation_id, hash, now, now + 604_800_000, session?.user.id ?? null),
    db.prepare("UPDATE uranus_notes SET purge_pending=1, revision=revision+1, last_operation_id=?, updated_at=? WHERE id=? AND revision=? AND user_id IS ? AND deleted_at IS NOT NULL AND purge_pending=0 AND EXISTS (SELECT 1 FROM uranus_runtime_state WHERE id=1 AND mode='normal')").bind(input.operation_id, now, noteId, input.expected_revision, session?.user.id ?? null),
    db.prepare("INSERT INTO uranus_maintenance_jobs(id, kind, status, attempt, next_attempt_at, created_at, updated_at, user_id) SELECT ?, ?, 'queued', 0, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM uranus_notes WHERE id=? AND last_operation_id=? AND purge_pending=1)").bind(jobId, `purge_note:${noteId}`, now, now, now, session?.user.id ?? null, noteId, input.operation_id),
    db.prepare("INSERT INTO uranus_maintenance_job_targets(job_id,operation_id,user_id,note_id,storage,accepted_revision,child_job_id) SELECT ?,?,user_id,id,storage,revision,? FROM uranus_notes WHERE id=? AND last_operation_id=? AND EXISTS(SELECT 1 FROM uranus_maintenance_jobs WHERE id=?)").bind(jobId,input.operation_id,jobId,noteId,input.operation_id,jobId),
    db.prepare("UPDATE uranus_operations SET status='succeeded', result_id=?, result_revision=? WHERE operation_id=? AND EXISTS (SELECT 1 FROM uranus_maintenance_jobs WHERE id=?)").bind(jobId, input.expected_revision + 1, input.operation_id, jobId),
    db.prepare("UPDATE uranus_operations SET status='failed', result_code='REVISION_CONFLICT' WHERE operation_id=? AND status='pending'").bind(input.operation_id),
  ]);
  const operation = await existingOperation(db, input.operation_id, hash, session?.user.id ?? null);
  if (operation?.status !== "succeeded") throw new ApiError(409, "REVISION_CONFLICT", "笔记状态已改变");
  return acceptance(db,input.operation_id,jobId);
}

export async function queueEmptyTrash(db: D1Database, operationId: string, session?: AccountSession, protocol?: string) {
  if (await db.prepare("SELECT 1 FROM uranus_notes WHERE user_id IS ? AND storage='local' AND deleted_at IS NOT NULL").bind(session?.user.id ?? null).first()) requireLocalProtocol(protocol);
  validateOperationId(operationId);
  const hash = await requestHash("POST", "/api/notes/empty-trash", { operation_id: operationId });
  const replay = await existingOperation(db, operationId, hash, session?.user.id ?? null);
  if (replay?.status === "succeeded" && replay.result_id) return acceptance(db,operationId,replay.result_id);
  if (replay) throw new ApiError(replay.status === "pending" ? 202 : 409, replay.result_code ?? "EMPTY_TRASH_FAILED", "清空操作未完成");
  const jobId = randomId();
  const now = Date.now();
  await businessWrite(db, session, [
    db.prepare("INSERT INTO uranus_operations(operation_id, scope, request_hash, status, created_at, expires_at, user_id) VALUES (?, 'trash.empty', ?, 'pending', ?, ?, ?)").bind(operationId, hash, now, now + 604_800_000, session?.user.id ?? null),
    db.prepare("INSERT INTO uranus_maintenance_jobs(id, kind, status, attempt, next_attempt_at, created_at, updated_at, user_id) SELECT ?, 'empty_trash', 'queued', 0, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM uranus_runtime_state WHERE id=1 AND mode='normal')").bind(jobId, now, now, now, session?.user.id ?? null),
    db.prepare("INSERT INTO uranus_maintenance_job_targets(job_id,operation_id,user_id,note_id,storage,accepted_revision) SELECT ?,?,user_id,id,storage,revision+1 FROM uranus_notes WHERE user_id IS ? AND deleted_at IS NOT NULL AND purge_pending=0 AND EXISTS(SELECT 1 FROM uranus_maintenance_jobs WHERE id=?)").bind(jobId,operationId,session?.user.id ?? null,jobId),
    db.prepare("UPDATE uranus_notes SET purge_pending=1,revision=revision+1,last_operation_id=?,updated_at=? WHERE id IN (SELECT note_id FROM uranus_maintenance_job_targets WHERE job_id=?) AND user_id IS ? AND deleted_at IS NOT NULL AND purge_pending=0").bind(operationId,now,jobId,session?.user.id ?? null),
    db.prepare("UPDATE uranus_operations SET status='succeeded', result_id=? WHERE operation_id=? AND EXISTS (SELECT 1 FROM uranus_maintenance_jobs WHERE id=?)").bind(jobId, operationId, jobId),
    db.prepare("UPDATE uranus_operations SET status='failed', result_code='MAINTENANCE_MODE' WHERE operation_id=? AND status='pending'").bind(operationId),
  ]);
  const accepted = await existingOperation(db,operationId,hash,session?.user.id ?? null);
  if (accepted?.status !== "succeeded") throw new ApiError(503,"MAINTENANCE_MODE","Write unavailable");
  return acceptance(db,operationId,jobId);
}

export async function getJob(db: D1Database, id: string, session?: AccountSession) {
  const job = await db.prepare("SELECT id, kind, status, cursor, attempt, next_attempt_at, last_error_code, created_at, updated_at FROM uranus_maintenance_jobs WHERE id=? AND user_id IS ?").bind(id, session?.user.id ?? null).first<{id:string;status:string;[key:string]:unknown}>();
  if (!job) throw new ApiError(404, "JOB_NOT_FOUND", "维护任务不存在");
  const counts = await db.prepare("SELECT status,COUNT(*) AS count FROM uranus_maintenance_job_targets WHERE job_id=? GROUP BY status").bind(id).all();
  return { ...job, targets: counts.results };
}

async function acquireJob(db: D1Database, jobId: string, owner: string, now: number) {
  const result = await db.prepare("UPDATE uranus_maintenance_jobs SET status='running', lease_owner=?, lease_until=?, attempt=attempt+1, updated_at=? WHERE id=? AND status IN ('queued','retry_wait') AND (next_attempt_at IS NULL OR next_attempt_at<=?) AND (lease_until IS NULL OR lease_until<?) AND EXISTS (SELECT 1 FROM uranus_runtime_state WHERE id=1 AND mode='normal')").bind(owner, now + 120_000, now, jobId, now, now).run();
  if (result.meta.changes === 1) await db.prepare("UPDATE uranus_maintenance_job_targets SET status='running' WHERE child_job_id=? AND status<>'succeeded'").bind(jobId).run();
  return (result.meta.changes ?? 0) === 1;
}

async function finishJob(db: D1Database, jobId: string, owner: string) {
  await db.prepare("UPDATE uranus_maintenance_jobs SET status='succeeded', lease_owner=NULL, lease_until=NULL, updated_at=? WHERE id=? AND lease_owner=?").bind(Date.now(), jobId, owner).run();
}

async function retryJob(db: D1Database, jobId: string, owner: string, code: string) {
  const job = await db.prepare("SELECT attempt FROM uranus_maintenance_jobs WHERE id=? AND lease_owner=?").bind(jobId, owner).first<{ attempt: number }>();
  const attempt = job?.attempt ?? 8;
  const failed = attempt >= 8;
  await db.prepare("UPDATE uranus_maintenance_job_targets SET status=?,error_code=? WHERE child_job_id=? AND status<>'succeeded'").bind(failed ? "failed" : "retry_wait",code,jobId).run();
  const delay = Math.min(3_600_000, 60_000 * 2 ** Math.max(0, attempt - 1));
  await db.prepare("UPDATE uranus_maintenance_jobs SET status=?, next_attempt_at=?, last_error_code=?, lease_owner=NULL, lease_until=NULL, updated_at=? WHERE id=? AND lease_owner=?").bind(failed ? "failed" : "retry_wait", failed ? null : Date.now() + delay + Math.floor(Math.random() * 10_000), code, Date.now(), jobId, owner).run();
}

async function processPurgeNote(db: D1Database, bucket: R2Bucket, jobId: string, owner: string, noteId: number, userId: string | null) {
  if (!await db.prepare("SELECT id FROM uranus_notes WHERE id=? AND user_id IS ? AND purge_pending=1").bind(noteId, userId).first()) {
    await retryJob(db, jobId, owner, "PURGE_OWNER_MISMATCH");
    return;
  }
  const attachments = await db.prepare("SELECT id, object_key FROM uranus_attachments WHERE note_id=? LIMIT 20").bind(noteId).all<{ id: string; object_key: string }>();
  for (const attachment of attachments.results) {
    const claimed = await db.prepare("UPDATE uranus_attachments SET status='deleting', updated_at=? WHERE id=? AND note_id=? AND EXISTS (SELECT 1 FROM uranus_maintenance_jobs WHERE id=? AND user_id IS ? AND lease_owner=? AND lease_until>?) AND EXISTS(SELECT 1 FROM uranus_runtime_state WHERE id=1 AND mode='normal')").bind(Date.now(), attachment.id, noteId, jobId, userId, owner, Date.now()).run();
    if (claimed.meta.changes !== 1) return;
    if (!attachment.object_key.startsWith("uranus/attachments/")) { await retryJob(db, jobId, owner, "INVALID_ATTACHMENT_KEY"); return; }
    try {
      await bucket.delete(attachment.object_key);
      await db.prepare("DELETE FROM uranus_attachments WHERE id=? AND status='deleting'").bind(attachment.id).run();
    } catch {
      await db.prepare("UPDATE uranus_attachments SET last_error_code='R2_DELETE_FAILED', updated_at=? WHERE id=?").bind(Date.now(), attachment.id).run();
      await retryJob(db, jobId, owner, "R2_DELETE_FAILED");
      return;
    }
  }
  const remaining = await db.prepare("SELECT 1 FROM uranus_attachments WHERE note_id=? LIMIT 1").bind(noteId).first();
  if (remaining) {
    await db.prepare("UPDATE uranus_maintenance_jobs SET status='queued', lease_owner=NULL, lease_until=NULL, next_attempt_at=?, updated_at=? WHERE id=? AND lease_owner=?").bind(Date.now(), Date.now(), jobId, owner).run();
    return;
  }
  const commitNow = Date.now();
  await db.batch([
    db.prepare("UPDATE uranus_maintenance_job_targets SET status='succeeded',completed_at=?,error_code=NULL WHERE note_id=? AND child_job_id=? AND EXISTS(SELECT 1 FROM uranus_notes WHERE id=? AND user_id IS ? AND purge_pending=1) AND EXISTS(SELECT 1 FROM uranus_maintenance_jobs WHERE id=? AND lease_owner=? AND lease_until>?)").bind(commitNow,noteId,jobId,noteId,userId,jobId,owner,commitNow),
    db.prepare("DELETE FROM uranus_notes WHERE id=? AND user_id IS ? AND purge_pending=1 AND EXISTS (SELECT 1 FROM uranus_maintenance_jobs WHERE id=? AND lease_owner=? AND lease_until>?)").bind(noteId,userId,jobId,owner,commitNow),
    db.prepare("UPDATE uranus_maintenance_jobs SET status='succeeded', lease_owner=NULL, lease_until=NULL, updated_at=? WHERE id=? AND lease_owner=? AND lease_until>? AND NOT EXISTS(SELECT 1 FROM uranus_notes WHERE id=?)").bind(commitNow, jobId, owner, commitNow, noteId),
  ]);
}

async function processEmptyTrash(db: D1Database, jobId: string, owner: string, userId: string | null) {
  const now = Date.now();
  const targets = await db.prepare("SELECT note_id FROM uranus_maintenance_job_targets WHERE job_id=? AND child_job_id IS NULL AND status<>'succeeded' ORDER BY note_id LIMIT 25").bind(jobId).all<{note_id:number}>();
  for (const {note_id} of targets.results) {
    const child = `${jobId}:${note_id}`;
    await db.batch([
      db.prepare("INSERT OR IGNORE INTO uranus_maintenance_jobs(id,kind,status,attempt,next_attempt_at,created_at,updated_at,user_id) SELECT ?,?,'queued',0,?,?,?,? WHERE EXISTS(SELECT 1 FROM uranus_maintenance_jobs WHERE id=? AND lease_owner=? AND lease_until>?)").bind(child,`purge_note:${note_id}`,now,now,now,userId,jobId,owner,now),
      db.prepare("UPDATE uranus_maintenance_job_targets SET child_job_id=? WHERE job_id=? AND note_id=? AND EXISTS(SELECT 1 FROM uranus_maintenance_jobs WHERE id=?)").bind(child,jobId,note_id,child),
    ]);
  }
  const failed = await db.prepare("SELECT 1 FROM uranus_maintenance_job_targets WHERE job_id=? AND status='failed' LIMIT 1").bind(jobId).first();
  const pending = await db.prepare("SELECT 1 FROM uranus_maintenance_job_targets WHERE job_id=? AND status<>'succeeded' LIMIT 1").bind(jobId).first();
  if (failed) await db.prepare("UPDATE uranus_maintenance_jobs SET status='failed',last_error_code='CHILD_FAILED',lease_owner=NULL,lease_until=NULL,updated_at=? WHERE id=? AND lease_owner=?").bind(now,jobId,owner).run();
  else if (pending) await db.prepare("UPDATE uranus_maintenance_jobs SET status='queued',lease_owner=NULL,lease_until=NULL,next_attempt_at=?,updated_at=? WHERE id=? AND lease_owner=?").bind(now,now,jobId,owner).run();
  else await finishJob(db,jobId,owner);
}

export async function discoverExpiredTrash(db: D1Database) {
  const notes = await db.prepare("SELECT id FROM uranus_notes WHERE storage='remote' AND deleted_at IS NOT NULL AND deleted_at<=? AND purge_pending=0 LIMIT 100").bind(Date.now() - 30 * 86_400_000).all<{ id: number }>();
  const now = Date.now();
  for (const note of notes.results) {
    const jobId = randomId();
    await db.batch([
      db.prepare("UPDATE uranus_notes SET purge_pending=1, revision=revision+1, updated_at=? WHERE id=? AND storage='remote' AND deleted_at IS NOT NULL AND purge_pending=0 AND EXISTS (SELECT 1 FROM uranus_runtime_state WHERE id=1 AND mode='normal')").bind(now, note.id),
      db.prepare("INSERT INTO uranus_maintenance_jobs(id, kind, status, attempt, next_attempt_at, created_at, updated_at, user_id) SELECT ?, ?, 'queued', 0, ?, ?, ?, user_id FROM uranus_notes WHERE id=? AND purge_pending=1").bind(jobId, `purge_note:${note.id}`, now, now, now, note.id),
    ]);
  }
}

export async function processMaintenance(db: D1Database, bucket: R2Bucket) {
  const now = Date.now();
  if (!(await db.prepare("SELECT 1 FROM uranus_runtime_state WHERE id=1 AND mode='normal'").first())) return;
  // Recover interrupted attachment deletes, including records left by older clients.
  // A stable job id prevents repeated scans from resetting retry limits/backoff.
  await db.prepare(`INSERT OR IGNORE INTO uranus_maintenance_jobs(id, kind, status, attempt, next_attempt_at, created_at, updated_at, user_id)
    SELECT 'delete_attachment:' || a.id, 'delete_attachment:' || a.id, 'queued', 0, ?, ?, ?, n.user_id
    FROM uranus_attachments a JOIN uranus_notes n ON n.id=a.note_id
    WHERE a.status='deleting' AND a.updated_at<=? AND n.purge_pending=0
      AND NOT EXISTS (SELECT 1 FROM uranus_attachment_refs WHERE attachment_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM uranus_maintenance_jobs WHERE id='delete_attachment:' || a.id)
    ORDER BY a.updated_at, a.id LIMIT 20`).bind(now, now, now, now - 120_000).run();
  await db.prepare(`UPDATE uranus_maintenance_jobs SET status=CASE WHEN attempt>=8 THEN 'failed' ELSE 'retry_wait' END,
    lease_owner=NULL, lease_until=NULL, next_attempt_at=CASE WHEN attempt>=8 THEN NULL ELSE ? END, last_error_code='LEASE_EXPIRED', updated_at=?
    WHERE status='running' AND lease_until<=?`).bind(now, now, now).run();
  await db.prepare("UPDATE uranus_maintenance_job_targets SET status=(SELECT status FROM uranus_maintenance_jobs WHERE id=child_job_id),error_code='LEASE_EXPIRED' WHERE status='running' AND EXISTS(SELECT 1 FROM uranus_maintenance_jobs WHERE id=child_job_id AND status IN ('retry_wait','failed'))").run();
  const jobs = await db.prepare("SELECT id, kind, user_id FROM uranus_maintenance_jobs WHERE status IN ('queued','retry_wait') AND (next_attempt_at IS NULL OR next_attempt_at<=?) ORDER BY created_at LIMIT 5").bind(now).all<{ id: string; kind: string; user_id: string | null }>();
  for (const job of jobs.results) {
    const owner = randomId();
    if (!(await acquireJob(db, job.id, owner, Date.now()))) continue;
    try {
      if (job.kind === "empty_trash") await processEmptyTrash(db, job.id, owner, job.user_id);
      else if (job.kind.startsWith("delete_attachment:")) await processAttachmentDelete(db, bucket, job.id, owner, job.kind.slice(18), job.user_id);
      else if (job.kind.startsWith("purge_note:")) await processPurgeNote(db, bucket, job.id, owner, Number(job.kind.slice(11)), job.user_id);
      else await retryJob(db, job.id, owner, "UNKNOWN_JOB_KIND");
    } catch {
      await retryJob(db, job.id, owner, "JOB_EXECUTION_FAILED");
    }
  }
  const candidates = await db.prepare("SELECT id, object_key FROM uranus_attachments WHERE status='ready' AND unreferenced_at IS NOT NULL AND unreferenced_at<=? AND NOT EXISTS (SELECT 1 FROM uranus_attachment_refs WHERE attachment_id=uranus_attachments.id) LIMIT 20").bind(now - 86_400_000).all<{ id: string; object_key: string }>();
  for (const attachment of candidates.results) {
    const claimed = await db.prepare("UPDATE uranus_attachments SET status='deleting', updated_at=? WHERE id=? AND status='ready' AND unreferenced_at<=? AND NOT EXISTS (SELECT 1 FROM uranus_attachment_refs WHERE attachment_id=?)").bind(now, attachment.id, now - 86_400_000, attachment.id).run();
    if ((claimed.meta.changes ?? 0) !== 1) continue;
    try { await bucket.delete(attachment.object_key); await db.prepare("DELETE FROM uranus_attachments WHERE id=? AND status='deleting'").bind(attachment.id).run(); }
    catch { await db.prepare("UPDATE uranus_attachments SET last_error_code='R2_DELETE_FAILED', updated_at=? WHERE id=?").bind(Date.now(), attachment.id).run(); }
  }
}

async function processAttachmentDelete(db: D1Database, bucket: R2Bucket, jobId: string, owner: string, id: string, userId: string | null) {
  const attachment = await db.prepare(`SELECT a.object_key FROM uranus_attachments a JOIN uranus_notes n ON n.id=a.note_id
    WHERE a.id=? AND n.user_id IS ? AND a.status='deleting' AND n.purge_pending=0
    AND NOT EXISTS (SELECT 1 FROM uranus_attachment_refs WHERE attachment_id=a.id)
    AND EXISTS (SELECT 1 FROM uranus_maintenance_jobs WHERE id=? AND lease_owner=? AND lease_until>?)
    AND EXISTS (SELECT 1 FROM uranus_runtime_state WHERE id=1 AND mode='normal')`).bind(id, userId, jobId, owner, Date.now()).first<{ object_key: string }>();
  if (!attachment) {
    if (!(await db.prepare("SELECT 1 FROM uranus_attachments WHERE id=?").bind(id).first())) await finishJob(db, jobId, owner);
    else await retryJob(db, jobId, owner, "ATTACHMENT_DELETE_BLOCKED");
    return;
  }
  if (!attachment.object_key.startsWith("uranus/attachments/")) {
    await retryJob(db, jobId, owner, "INVALID_ATTACHMENT_KEY");
    return;
  }
  try {
    // R2 delete is idempotent: also completes a prior R2 success / D1 failure.
    await bucket.delete(attachment.object_key);
    await db.prepare(`DELETE FROM uranus_attachments WHERE id=? AND status='deleting'
      AND NOT EXISTS (SELECT 1 FROM uranus_attachment_refs WHERE attachment_id=?)
      AND EXISTS (SELECT 1 FROM uranus_maintenance_jobs WHERE id=? AND lease_owner=? AND lease_until>?)`).bind(id, id, jobId, owner, Date.now()).run();
    if (!(await db.prepare("SELECT 1 FROM uranus_attachments WHERE id=?").bind(id).first())) await finishJob(db, jobId, owner);
    else await retryJob(db, jobId, owner, "ATTACHMENT_DELETE_BLOCKED");
  } catch {
    await db.prepare("UPDATE uranus_attachments SET last_error_code='R2_DELETE_FAILED', updated_at=? WHERE id=? AND status='deleting'").bind(Date.now(), id).run();
    await retryJob(db, jobId, owner, "R2_DELETE_FAILED");
  }
}

async function acceptance(db: D1Database, operationId: string, jobId: string) {
  const count = await db.prepare("SELECT COUNT(*) AS count FROM uranus_maintenance_job_targets WHERE job_id=?").bind(jobId).first<{count:number}>();
  return { operation_id:operationId,job_id:jobId,status:"queued",target_count:count?.count ?? 0 };
}
export async function getJobTargets(db: D1Database,id: string,cursor: number,limit: number,session?: AccountSession) {
  await getJob(db,id,session);
  if (!Number.isSafeInteger(cursor) || cursor<0 || !Number.isInteger(limit) || limit<1 || limit>100) throw new ApiError(400,"INVALID_PAGE","Invalid target page");
  const rows = await db.prepare("SELECT note_id AS noteId,storage,accepted_revision AS acceptedRevision,child_job_id AS childJobId,status,completed_at AS completedAt,error_code AS errorCode,operation_id FROM uranus_maintenance_job_targets WHERE job_id=? AND user_id IS ? AND note_id>? ORDER BY note_id LIMIT ?").bind(id,session?.user.id ?? null,cursor,limit+1).all();
  const operation = await db.prepare("SELECT operation_id FROM uranus_operations WHERE result_id=? AND user_id IS ? AND scope IN ('note.purge','trash.empty')").bind(id,session?.user.id ?? null).first<{operation_id:string}>();
  const items = rows.results.slice(0,limit);
  return { items,nextCursor:rows.results.length>limit ? items.at(-1)?.noteId : null,operation_id:operation?.operation_id ?? rows.results[0]?.operation_id ?? null };
}
