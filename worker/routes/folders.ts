import { LOCAL_PROTOCOL_HEADER, storageSchema } from "../../shared/localNotes";
import { Hono } from "hono";
import { folderSchema } from "../../shared/validation";
import { ApiError } from "../lib/http";
import { createFolder, deleteFolder, listFolders, renameFolder } from "../services/folders";
import type { Env, AppVariables } from "../types";

export const folderRoutes = new Hono<{ Bindings: Env; Variables: AppVariables }>();
const idOf = (value: string) => {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw new ApiError(400, "INVALID_ID", "无效的文件夹 id");
  return id;
};

folderRoutes.get("/", async (c) => c.json(await listFolders(c.env.DB, c.get("accountSession"))));
folderRoutes.post("/", async (c) => {
  const parsed = folderSchema.extend({ storage: storageSchema.default("remote") }).strict().safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new ApiError(400, "VALIDATION_ERROR", "文件夹名称无效");
  if (parsed.data.storage === "local") {
    if (c.req.header(LOCAL_PROTOCOL_HEADER) !== "1") throw new ApiError(409,"LOCAL_CLIENT_UPGRADE_REQUIRED","请刷新应用以操作本机笔记");
    if (c.env.APP_ENV !== "development") throw new ApiError(409,"LOCAL_FEATURE_NOT_READY","本机笔记保护闭环尚未完成");
  }
  return c.json(await createFolder(c.env.DB, parsed.data.name, c.get("accountSession"), parsed.data.storage, c.req.header(LOCAL_PROTOCOL_HEADER)), 201);
});
folderRoutes.patch("/:id", async (c) => {
  const parsed = folderSchema.strict().safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new ApiError(400, "VALIDATION_ERROR", "文件夹名称无效");
  return c.json(await renameFolder(c.env.DB, idOf(c.req.param("id")), parsed.data.name, c.get("accountSession"), c.req.header(LOCAL_PROTOCOL_HEADER)));
});
folderRoutes.delete("/:id", async (c) => c.json(await deleteFolder(c.env.DB, idOf(c.req.param("id")), c.get("accountSession"), c.req.header(LOCAL_PROTOCOL_HEADER))));
