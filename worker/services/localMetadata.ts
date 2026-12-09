import type { z } from "zod";
import { localCreateSchema, localPatchSchema, storageSchema } from "../../shared/localNotes";
import type { NoteDetail } from "../../shared/dto";
import { EMPTY_CONTENT } from "../../shared/dto";
import { normalizeSearch } from "../../shared/content";
import { ApiError } from "../lib/http";
import { randomSafeInteger, requestHash } from "../lib/crypto";
import { existingOperation, validateOperationId } from "./operations";
import { businessWrite } from "./businessWrite";
import type { AccountSession } from "./accountSessions";

export function requireLocalProtocol(protocol?: string) {
  if (protocol !== "1") throw new ApiError(409, "LOCAL_CLIENT_UPGRADE_REQUIRED", "请刷新应用以操作本机笔记");
}
export async function resourceStorage(db: D1Database, kind: "note" | "folder", id: number, session?: AccountSession) {
  const table = kind === "note" ? "uranus_notes" : "uranus_folders";
  const row = await db.prepare(`SELECT storage FROM ${table} WHERE id=? AND user_id IS ?`).bind(id, session?.user.id ?? null).first<{ storage: string }>();
  if (!row) throw new ApiError(404, kind === "note" ? "NOTE_NOT_FOUND" : "FOLDER_NOT_FOUND", "记录不存在");
  const parsed = storageSchema.safeParse(row.storage);
  if (!parsed.success) throw new ApiError(409, "LOCAL_CLIENT_UPGRADE_REQUIRED", "存储类型不受支持");
  return parsed.data;
}
export async function createLocalMetadata(db: D1Database, raw: z.input<typeof localCreateSchema>, session?: AccountSession, protocol?: string) {
  requireLocalProtocol(protocol);
  const input = localCreateSchema.parse(raw);
  validateOperationId(input.operation_id);
  if (await resourceStorage(db, "folder", input.folder_id, session) !== "local") throw new ApiError(409, "STORAGE_MISMATCH", "笔记本类型不一致");
  const hash = await requestHash("POST", "/api/notes", input);
  const replay = await existingOperation(db, input.operation_id, hash, session?.user.id ?? null);
  if (replay) {
    if (replay.status === "succeeded" && replay.result_id) return getLocalMetadata(db, Number(replay.result_id), session);
    throw new ApiError(replay.status === "pending" ? 202 : 409, replay.result_code ?? "OPERATION_PENDING", "操作未完成");
  }
  const id = randomSafeInteger(), now = Date.now(), user = session?.user.id ?? null;
  await businessWrite(db, session, [
    db.prepare("INSERT INTO uranus_operations(operation_id,scope,request_hash,status,created_at,expires_at,user_id) VALUES (?,'note.create',?,'pending',?,?,?)").bind(input.operation_id, hash, now, now + 604800000, user),
    db.prepare(`INSERT INTO uranus_notes(id,folder_id,title,snippet,content_json,content_schema_version,revision,last_operation_id,created_at,updated_at,user_id,storage)
      SELECT ?,? ,?,'',?,1,1,?,?,?,?,'local' WHERE EXISTS(SELECT 1 FROM uranus_folders WHERE id=? AND user_id IS ? AND storage='local') AND EXISTS(SELECT 1 FROM uranus_runtime_state WHERE id=1 AND mode='normal')`).bind(id,input.folder_id,input.title,JSON.stringify(EMPTY_CONTENT),input.operation_id,now,now,user,input.folder_id,user),
    db.prepare("INSERT INTO uranus_note_search(note_id,normalized_title,normalized_text,source_revision) SELECT id,?,'',revision FROM uranus_notes WHERE id=? AND last_operation_id=?").bind(normalizeSearch(input.title),id,input.operation_id),
    db.prepare("UPDATE uranus_operations SET status='succeeded',result_id=?,result_revision=1 WHERE operation_id=? AND EXISTS(SELECT 1 FROM uranus_notes WHERE id=? AND last_operation_id=?)").bind(String(id),input.operation_id,id,input.operation_id),
    db.prepare("UPDATE uranus_operations SET status='failed',result_code='CREATE_FAILED' WHERE operation_id=? AND status='pending'").bind(input.operation_id),
  ]);
  const result = await existingOperation(db,input.operation_id,hash,user);
  if (result?.status !== "succeeded") throw new ApiError(409,"CREATE_FAILED","创建未完成，请保留本机准备记录");
  return getLocalMetadata(db,id,session);
}
export async function patchLocalMetadata(db: D1Database, id: number, raw: z.input<typeof localPatchSchema>, session?: AccountSession, protocol?: string) {
  requireLocalProtocol(protocol);
  const input = localPatchSchema.parse(raw);
  validateOperationId(input.operation_id);
  const current = await getLocalMetadata(db,id,session);
  if (current.storage !== "local") throw new ApiError(409,"STORAGE_MISMATCH","笔记类型不一致");
  const hash = await requestHash("PATCH",`/api/notes/${id}`,input), user = session?.user.id ?? null;
  const replay = await existingOperation(db,input.operation_id,hash,user);
  if (replay) {
    if (replay.status === "succeeded") return { note: current, operation_id: input.operation_id, applied_revision: replay.result_revision };
    throw new ApiError(replay.status === "pending" ? 202 : 409,replay.result_code ?? "OPERATION_PENDING","操作未完成");
  }
  if (current.deletedAt !== null) throw new ApiError(409,"NOTE_IN_TRASH","请先恢复笔记");
  if (input.folder_id !== undefined && await resourceStorage(db,"folder",input.folder_id,session) !== "local") throw new ApiError(409,"STORAGE_MISMATCH","禁止跨存储移动");
  const fields: string[] = [], args: unknown[] = [];
  for (const key of ["title","folder_id","pinned","starred"] as const) if (input[key] !== undefined) { fields.push(`${key}=?`); args.push(typeof input[key] === "boolean" ? Number(input[key]) : input[key]); }
  const now = Date.now(), revision = input.expected_revision + 1;
  fields.push("revision=revision+1","updated_at=?","last_operation_id=?"); args.push(now,input.operation_id,id,user,input.expected_revision);
  const statements = [
    db.prepare("INSERT INTO uranus_operations(operation_id,scope,request_hash,status,created_at,expires_at,user_id) VALUES (?,'note.patch',?,'pending',?,?,?)").bind(input.operation_id,hash,now,now+604800000,user),
    db.prepare(`UPDATE uranus_notes SET ${fields.join(",")} WHERE id=? AND user_id IS ? AND revision=? AND storage='local' AND deleted_at IS NULL AND purge_pending=0 AND EXISTS(SELECT 1 FROM uranus_runtime_state WHERE id=1 AND mode='normal')`).bind(...args),
  ];
  if (input.title !== undefined) statements.push(db.prepare("UPDATE uranus_note_search SET normalized_title=?,normalized_text='',source_revision=? WHERE note_id=? AND EXISTS(SELECT 1 FROM uranus_notes WHERE id=? AND last_operation_id=?)").bind(normalizeSearch(input.title),revision,id,id,input.operation_id));
  statements.push(
    db.prepare("UPDATE uranus_operations SET status='succeeded',result_id=?,result_revision=? WHERE operation_id=? AND EXISTS(SELECT 1 FROM uranus_notes WHERE id=? AND last_operation_id=?)").bind(String(id),revision,input.operation_id,id,input.operation_id),
    db.prepare("UPDATE uranus_operations SET status='failed',result_code='REVISION_CONFLICT' WHERE operation_id=? AND status='pending'").bind(input.operation_id),
  );
  await businessWrite(db,session,statements);
  const result = await existingOperation(db,input.operation_id,hash,user);
  if (result?.status !== "succeeded") throw new ApiError(409,"REVISION_CONFLICT","元数据已更新",{ latest: await getLocalMetadata(db,id,session) });
  return { note: await getLocalMetadata(db,id,session), operation_id: input.operation_id, applied_revision: revision };
}

async function getLocalMetadata(db:D1Database,id:number,session?:AccountSession):Promise<NoteDetail> {
  const row=await db.prepare("SELECT id,folder_id,title,revision,pinned,starred,deleted_at,created_at,updated_at,storage FROM uranus_notes WHERE id=? AND user_id IS ? AND purge_pending=0").bind(id,session?.user.id ?? null).first<{id:number;folder_id:number;title:string;revision:number;pinned:number;starred:number;deleted_at:number | null;created_at:number;updated_at:number;storage:string}>();
  if(!row)throw new ApiError(404,"NOTE_NOT_FOUND","笔记不存在");
  if(row.storage!=="local")throw new ApiError(409,"STORAGE_MISMATCH","笔记类型不一致");
  return {id:row.id,folderId:row.folder_id,title:row.title,snippet:"",revision:row.revision,pinned:!!row.pinned,starred:!!row.starred,deletedAt:row.deleted_at,createdAt:row.created_at,updatedAt:row.updated_at,storage:"local",content:EMPTY_CONTENT,contentSchemaVersion:1};
}
