# HTTP API

所有业务 API 同源，认证使用 HttpOnly Cookie。除附件 GET 200/304 使用私有强缓存外，API 返回 `Cache-Control: no-store`。浏览器写请求必须带精确 `Origin` 和登录状态返回的 `X-CSRF-Token`。本文描述当前 v7 工作区，生产部署状态见实施记录。错误结构为：

```json
{"error":{"code":"REVISION_CONFLICT","message":"笔记已在其他位置更新","requestId":"..."}}
```

## 会话

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/session` | 会话状态和 CSRF token |
| POST | `/api/session` | `{email,password}` 登录并记住账号（最多 5 个）；已有有效活动会话时也要求其 CSRF |
| POST | `/api/session/activity` | 当前会话 CSRF + Origin；按小时条件续期，返回 {expiresAt} 并同步 Cookie；不续期其他账号 |
| DELETE | `/api/session` | 原子撤销本浏览器记住的全部有效会话并清活动/记住账号 Cookie；要求活动会话 CSRF |
| GET | `/api/account/sessions` | 从 Cookie 验证并返回已登录账号、到期时间、当前状态、limit 及 switchToken；没有有效凭据则空列表，不返回会话凭据 |
| POST | `/api/account/switch` | `{userId}`，精确 Origin + `X-Account-Switch-Token`；仅切换 Cookie 持有的有效会话，不续期；不要求活动会话仍有效 |
| POST | `/api/account/forget` | `{userId}`，活动会话 CSRF；仅移除 Cookie 中持有的非当前账号会话，不删除用户或笔记 |
| POST | `/api/register` | `{email,username,password,confirmPassword}`，默认关闭，100 人硬上限 |
| GET/PATCH | `/api/account` | 当前账号 / `{username}` 修改名称 |
| POST | `/api/account/email` | `{email,currentPassword}`；成功撤销全部会话 |
| POST | `/api/account/password` | `{currentPassword,password,confirmPassword}`；成功撤销全部会话 |
| GET | `/api/health` | 匿名总体状态 |

当前配置 `SESSION_TTL_SECONDS=604800`（7 天）。`uranus_session` 为活动凭据，`uranus_accounts` 为最多 5 个独立签名凭据的 HttpOnly Cookie；两者生产均 Secure/SameSite=Strict/Path=/。Cookie 与服务器当前到期时间保持一致；默认 7 天会话在前台真实交互后的成功业务请求触发滑动续期，每小时最多延期一次至当前时间后 7 天。切换本身不续期，后台轮询不触发续期。账号列表接口返回的 switchToken 仅用于该 Cookie 账号集合的切换 CSRF，不可作为业务 API 会话凭据；集合变化后须重新获取。

## 文件夹与笔记

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET/POST | `/api/folders` | 列表/创建 |
| PATCH/DELETE | `/api/folders/:id` | 重命名/删除 |
| GET/POST | `/api/notes` | 分页筛选搜索/幂等创建 |
| GET/PATCH/DELETE | `/api/notes/:id` | 详情/条件保存/软删除；`hard=1` 排队清除 |
| GET | `/api/notes/:id/stats` | 只读概要：附件数量与大小（图片/文件、仅历史版本引用、待清理）、历史版本数量与最近时间；回收站笔记也可查询，越权 404 |
| POST | `/api/notes/:id/restore` | 从回收站恢复 |
| POST | `/api/notes/empty-trash` | 创建清空任务 |
| POST | `/api/import/markdown` | 导入 Markdown 并创建笔记 |

以下正文 PATCH 契约适用于 `storage=remote`。列表查询支持 `folder_id`、`starred=1`、`deleted=1`、`q`、`sort_by`、`sort_dir`、`page`、`pageSize`。PATCH 携带 `expected_revision`、UUIDv7 `operation_id`、当前客户端的 `content_schema_version: 15` 和要修改的字段。服务端兼容读取 schema 1—11，旧客户端不得覆盖较新 schema；版本常量以 `shared/schemaVersion.ts` 为准。label/fileAttachment/noteLink 分别从版本 6/7/8 开始支持；附件 display 属性从版本 9 开始，表格内文件附件从版本 10 开始，textColor mark 和 highlight 的 color 属性从版本 11 开始，颜色只接受共享白名单；inlineImage（行内图片）从版本 12 开始支持，只能位于段落内；段落和标题的 `indent` 属性（1–6 的整数，空或 0 表示无缩进）从版本 13 开始支持；代码块的布尔属性 `collapsed`（折叠状态）从版本 14 开始支持；行内文件附件节点 `inlineFile` 从版本 15 开始支持。

## v13 本机正文协议（本地开发验收）

文件夹和笔记 DTO 均带 `storage: "remote" | "local"`。创建文件夹默认 remote；显式 local 必须携带 `X-Uranus-Local-Protocol: 1`。当前只有 `APP_ENV=development` 允许创建 local 文件夹，生产入口在 P0 验收前关闭。类型不可修改；笔记继承文件夹类型，禁止跨类型移动。

所有 local 写入、恢复、删除，以及包含 local 目标的清空回收站命令均要求该协议头。它不替代 Cookie、CSRF、账号归属、revision 和维护状态校验。缺失返回 `409 LOCAL_CLIENT_UPGRADE_REQUIRED`。

- 创建：`POST /api/notes`，仅 `{operation_id, folder_id, title}`；标题允许空字符串，最多 256 个 Unicode 码点。
- 更新：`PATCH /api/notes/:id`，`operation_id`、`expected_revision` 加实际变更的 `title/pinned/starred/folder_id` 或显式 `touch: true`。空 PATCH 不作为 touch。服务端生成时间，不接受客户端时间、正文、摘要或内容 schema。
- `content` 或非空 `snippet` 返回 `409 LOCAL_CONTENT`；其它未声明字段也不接受。服务端只存固定占位 JSON 和空摘要；真实正文、附件及历史由独立 IndexedDB 管理。
- 附件上传/复制到 local、服务端 Markdown 导入到 local、手动远程版本及恢复、远程 stats 均拒绝。版本列表为空；客户端从本机读取历史和统计。详情的占位 JSON 不能作为真实正文。
- 硬删除与清空回收站的 202 返回 `operation_id/job_id/status/target_count`。只表示任务被接受。
- `GET /api/maintenance/jobs/:id/targets?cursor=<noteId>&limit=50` 按 noteId 升序返回当前账号的固定集合；limit 最大 100，带 `nextCursor`。条目包含 storage、acceptedRevision、childJobId、status、completedAt、errorCode。只有同一删除任务逐篇 `succeeded` 和完成时间可作为清理依据；普通详情 404 不可替代。
- local 不参与 30 天自动过期清理；local 文件夹包含任何尚未完成清除的笔记（含回收站）时拒绝删除。

本地数据格式、归档与验收状态见 [v13 实施记录](../implementation/implementation-v13.md)。服务端备份不包含浏览器中的唯一正文。

## 附件与版本

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/attachments` | multipart：`file/note_id/operation_id` |
| GET/DELETE | `/api/attachments/:id` | 私有流式读取/删除无引用附件 |
| POST | `/api/attachments/:id/copy` | 跨笔记复制 |
| GET/POST | `/api/notes/:id/versions` | 列表/手动标记 |
| GET | `/api/notes/:id/versions/:vid` | 快照正文 |
| POST | `/api/notes/:id/versions/:vid/restore` | 原子备份当前正文并恢复 |

附件接受 PNG/JPEG/WebP/GIF、PDF、docx/xlsx/pptx、ZIP、TXT/Markdown/CSV/JSON/YAML（文本须为无 NUL 的合法 UTF-8），具体 MIME 白名单见 `shared/files.ts`。最大 10,000,000 字节、请求体上限 10.5 MB 不变；正文 JSON 最大 1,500,000 UTF-8 字节。

附件 200/304 为 `Cache-Control: private, max-age=31536000, immutable`，ETag 条件判断前执行用户归属校验。图片 inline；其他文件强制 `Content-Disposition: attachment`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; sandbox`。本机已缓存副本可能在退出登录或服务端删除后保留，浏览器淘汰时机不保证。

## 用户级任务与运维

GET /api/maintenance/jobs/:id 和 POST /api/maintenance/jobs/:id/retry 仅限当前用户任务。全库 mode/backup/restore/attachments 维护接口已移除，默认 admin 也没有全库权限。所有业务路径、列表、搜索、版本、附件和幂等回执按会话 user_id 授权；越权返回统一 404。

## v11 笔记详情条件读取

`GET /api/notes/:id` 返回 `ETag` 和 `X-Note-Representation-Version`。同一账号、笔记、revision 和表示格式下，携带匹配 `If-None-Match` 的请求返回无正文的 304；条件校验仍先执行会话和用户归属校验，软删除沿用回收站可见性，purge_pending 返回 404。200/304 均保持 `Cache-Control: no-store`。

普通笔记列表也返回相同的表示格式响应头，供客户端复用列表条目的 revision；列表没有 ETag 或额外版本计数。客户端仅在本次身份激活已完成该笔记首次无条件详情校验后，才允许使用 60 秒有效期、列表版本或详情条件请求。缓存清理只影响本机服务器副本，草稿与服务器数据不受影响。
