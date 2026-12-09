import { LOCAL_PROTOCOL_HEADER, localCreateSchema, localPatchSchema } from "../../shared/localNotes";
import { resourceStorage, requireLocalProtocol, createLocalMetadata, patchLocalMetadata } from "../services/localMetadata";
import { NOTE_REPRESENTATION_VERSION, noteEtag, matchesNoteEtag } from "../../shared/noteCache";
import { Hono } from "hono";
import { z } from "zod";
import { createNoteSchema, patchNoteSchema } from "../../shared/validation";
import { ApiError } from "../lib/http";
import { changeDeletedState, createManualVersion, createNote, getNote, getVisibleNoteRevision, getVersion, listNotes, listVersions, patchNote, restoreVersion } from "../services/notes";
import type { Env, AppVariables } from "../types";
import { getNoteStats } from "../services/noteStats";
import { queueEmptyTrash, queueHardDelete } from "../services/maintenance";
import { RECENT_NOTE_LIMIT } from "../../shared/recentNotes";

export const noteRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();
const idOf = (value: string, label = "笔记") => {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw new ApiError(400, "INVALID_ID", `无效的${label} id`);
  return id;
};
noteRoutes.use("/:id/*", async (c,next) => {
  const id = Number(c.req.param("id"));
  if (Number.isSafeInteger(id) && await resourceStorage(c.env.DB,"note",id,c.get("accountSession")) === "local") {
    if (c.req.method !== "GET") requireLocalProtocol(c.req.header(LOCAL_PROTOCOL_HEADER));
    if (c.req.path.endsWith("/stats") || (c.req.method !== "GET" && c.req.path.includes("/versions"))) throw new ApiError(409,"LOCAL_CONTENT","此操作需要本机正文");
  }
  await next();
});
const revisionOperationSchema = z.object({ operation_id: z.string().uuid(), expected_revision: z.number().int().positive() });

noteRoutes.get("/", async (c) => {
  c.header("X-Note-Representation-Version", NOTE_REPRESENTATION_VERSION);
  const query = c.req.query();
  if (query.ids !== undefined && (query.ids.length > RECENT_NOTE_LIMIT * 17 || !/^\d+(,\d+)*$/.test(query.ids))) {
    throw new ApiError(400, "INVALID_ID", "笔记 ID 列表无效");
  }
  return c.json(await listNotes(c.env.DB, {
    folderId: query.folder_id ? idOf(query.folder_id, "文件夹") : undefined,
    ids: query.ids?.split(",").map(value => idOf(value)),
    starred: query.starred === "1",
    deleted: query.deleted === "1",
    q: query.q,
    sortBy: query.sort_by,
    sortDir: query.sort_dir,
    page: query.page ? Number(query.page) : undefined,
    pageSize: query.pageSize ? Number(query.pageSize) : undefined,
  }, c.get("accountSession")));
});

noteRoutes.post("/", async (c) => {
  const raw = await c.req.json().catch(() => null);
  if (raw?.folder_id && await resourceStorage(c.env.DB,"folder",Number(raw.folder_id),c.get("accountSession")) === "local") {
    requireLocalProtocol(c.req.header(LOCAL_PROTOCOL_HEADER));
    if ("content" in raw || ("snippet" in raw && raw.snippet !== "")) throw new ApiError(409,"LOCAL_CONTENT","本机正文不能上传");
    const local = localCreateSchema.safeParse(raw);
    if (!local.success) throw new ApiError(400,"VALIDATION_ERROR","本机创建请求无效");
    return c.json(await createLocalMetadata(c.env.DB,local.data,c.get("accountSession"),c.req.header(LOCAL_PROTOCOL_HEADER)),201);
  }
  const parsed = createNoteSchema.safeParse(raw);
  if (!parsed.success) throw new ApiError(400, "VALIDATION_ERROR", "新建笔记请求无效");
  return c.json(await createNote(c.env.DB, parsed.data, c.get("accountSession")), 201);
});

noteRoutes.post("/empty-trash", async (c) => {
  if (await c.env.DB.prepare("SELECT 1 FROM uranus_notes WHERE user_id IS ? AND storage='local' AND deleted_at IS NOT NULL").bind(c.get("accountSession")?.user.id ?? null).first()) { requireLocalProtocol(c.req.header(LOCAL_PROTOCOL_HEADER)); }
  const parsed = z.object({ operation_id: z.string().uuid() }).safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new ApiError(400, "VALIDATION_ERROR", "清空回收站请求无效");
  return c.json(await queueEmptyTrash(c.env.DB, parsed.data.operation_id, c.get("accountSession"), c.req.header(LOCAL_PROTOCOL_HEADER)), 202);
});

noteRoutes.get("/:id/stats", async (c) => c.json(await getNoteStats(c.env.DB, idOf(c.req.param("id")), c.get("accountSession"))));
noteRoutes.get("/:id", async (c) => {
  const id = idOf(c.req.param("id"));
  const session = c.get("accountSession");
  const condition = c.req.header("If-None-Match");
  c.header("X-Note-Representation-Version", NOTE_REPRESENTATION_VERSION);
  c.header("Cache-Control", "no-store");
  if (condition) {
    const revision = await getVisibleNoteRevision(c.env.DB, id, session);
    const etag = noteEtag(session?.user.id ?? "", id, revision);
    if (matchesNoteEtag(condition, etag)) {
      c.header("ETag", etag);
      return c.body(null, 304);
    }
  }
  const note = await getNote(c.env.DB, id, session);
  c.header("ETag", noteEtag(session?.user.id ?? "", id, note.revision));
  return c.json(note);
});
noteRoutes.patch("/:id", async (c) => {
  const raw = await c.req.json().catch(() => null);
  const id = idOf(c.req.param("id"));
  if (await resourceStorage(c.env.DB,"note",id,c.get("accountSession")) === "local") {
    requireLocalProtocol(c.req.header(LOCAL_PROTOCOL_HEADER));
    if (raw && ("content" in raw || ("snippet" in raw && raw.snippet !== ""))) throw new ApiError(409,"LOCAL_CONTENT","本机正文不能上传");
    const local = localPatchSchema.safeParse(raw);
    if (!local.success) throw new ApiError(400,"VALIDATION_ERROR","本机修改请求无效");
    return c.json(await patchLocalMetadata(c.env.DB,id,local.data,c.get("accountSession"),c.req.header(LOCAL_PROTOCOL_HEADER)));
  }
  const parsed = patchNoteSchema.safeParse(raw);
  if (!parsed.success) throw new ApiError(400, "VALIDATION_ERROR", "保存请求无效");
  return c.json(await patchNote(c.env.DB, idOf(c.req.param("id")), parsed.data, c.get("accountSession")));
});
noteRoutes.delete("/:id", async (c) => {
  if (await resourceStorage(c.env.DB,"note",idOf(c.req.param("id")),c.get("accountSession")) === "local") { requireLocalProtocol(c.req.header(LOCAL_PROTOCOL_HEADER)); }
  const parsed = revisionOperationSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new ApiError(400, "VALIDATION_ERROR", "删除请求无效");
  if (c.req.query("hard") === "1") return c.json(await queueHardDelete(c.env.DB, idOf(c.req.param("id")), parsed.data, c.get("accountSession"), c.req.header(LOCAL_PROTOCOL_HEADER)), 202);
  return c.json(await changeDeletedState(c.env.DB, idOf(c.req.param("id")), parsed.data, false, c.get("accountSession"), c.req.header(LOCAL_PROTOCOL_HEADER)));
});
noteRoutes.post("/:id/restore", async (c) => {
  const parsed = revisionOperationSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new ApiError(400, "VALIDATION_ERROR", "恢复请求无效");
  return c.json(await changeDeletedState(c.env.DB, idOf(c.req.param("id")), parsed.data, true, c.get("accountSession"), c.req.header(LOCAL_PROTOCOL_HEADER)));
});
noteRoutes.get("/:id/versions", async (c) => c.json(await listVersions(c.env.DB, idOf(c.req.param("id")), Number(c.req.query("page") ?? 1), Number(c.req.query("pageSize") ?? 30), c.get("accountSession"))));
noteRoutes.post("/:id/versions", async (c) => {
  const parsed = z.object({ operation_id: z.string().uuid() }).safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new ApiError(400, "VALIDATION_ERROR", "创建版本请求无效");
  return c.json(await createManualVersion(c.env.DB, idOf(c.req.param("id")), parsed.data.operation_id, c.get("accountSession")), 201);
});
noteRoutes.get("/:id/versions/:vid", async (c) => c.json(await getVersion(c.env.DB, idOf(c.req.param("id")), idOf(c.req.param("vid"), "版本"), c.get("accountSession"))));
noteRoutes.post("/:id/versions/:vid/restore", async (c) => {
  const parsed = revisionOperationSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new ApiError(400, "VALIDATION_ERROR", "恢复版本请求无效");
  return c.json(await restoreVersion(c.env.DB, idOf(c.req.param("id")), idOf(c.req.param("vid"), "版本"), parsed.data, c.get("accountSession")));
});
