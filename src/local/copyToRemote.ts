import { validateAndDeriveContent } from "../../shared/content";
import { MAX_FILE_BYTES, MIME_EXTENSIONS } from "../../shared/files";
import type { ContentNode } from "../../shared/dto";
import { t } from "../state/locale";

/** The only client path that sends a local body to the ordinary cloud API.
 * Everything here is independent of React and of the browser: reading the local
 * database, calling the API and generating ids are injected, so the flow and
 * every failure in plan_v14 §6.4 can be exercised with a fake API. */

export type CloudAttachment = { id: string; fileName: string; mime: string; size: number };
export type CopySourceAttachment = { id: string; fileName: string; mime: string; size: number; blob: Blob };
export type CopySource = { content: ContentNode; contentSchemaVersion: number; attachments: ReadonlyMap<string, CopySourceAttachment | undefined> };
export type CopyItemKind = "image" | "file";
export type CopyItem = { id: string; kind: CopyItemKind; name: string | null; source: CopySourceAttachment | null };
/** What became of one local attachment. Without `attachment` it was not copied and becomes a placeholder. */
export type CopyOutcome = { kind: CopyItemKind; name: string | null; attachment?: CloudAttachment };
export type PreparedCopy = { content: ContentNode; title: string; charCount: number; totalBytes: number; items: CopyItem[] };

const attachmentTypes = new Set(["image", "inlineImage", "fileAttachment", "inlineFile"]);
const kindOf = (type: string | undefined): CopyItemKind => type === "image" || type === "inlineImage" ? "image" : "file";

export class CopyError extends Error {
  constructor(public code: string, message = code) { super(message); }
}

/** The body is checked with the shared validator. Attachments this browser
 * cannot supply are only recorded, never a reason to refuse the copy. */
export function prepareCopy(source: CopySource | undefined): PreparedCopy {
  if (!source) throw new CopyError("LOCAL_CONTENT_MISSING");
  // A body the shared validator rejects is reported as is; nothing is sent anywhere.
  const derived = validateAndDeriveContent(source.content, source.contentSchemaVersion);
  const kinds = new Map<string, CopyItemKind>(), names = new Map<string, string>();
  const visit = (node: ContentNode) => {
    if (attachmentTypes.has(node.type ?? "")) {
      const id = String(node.attrs?.attachmentId ?? "");
      kinds.set(id, kindOf(node.type));
      if (typeof node.attrs?.fileName === "string") names.set(id, node.attrs.fileName);
    }
    node.content?.forEach(visit);
  };
  visit(source.content);
  const items = derived.attachmentIds.map((id): CopyItem => {
    const record = source.attachments.get(id);
    return { id, kind: kinds.get(id) ?? "file", name: record?.fileName ?? names.get(id) ?? null, source: copyable(record) ? record : null };
  });
  return { content: source.content, title: derived.title, charCount: derived.charCount, totalBytes: items.reduce((sum, item) => sum + (item.source?.size ?? 0), 0), items };
}

function copyable(record: CopySourceAttachment | undefined): record is CopySourceAttachment {
  return !!record && !!record.fileName && Object.hasOwn(MIME_EXTENSIONS, record.mime) && record.size <= MAX_FILE_BYTES && record.blob.size === record.size;
}

const placeholder = (kind: CopyItemKind, name: string | null) => kind === "image"
  ? (name ? t("〔图片未复制：{0}〕", name) : t("〔图片未复制〕"))
  : (name ? t("〔附件未复制：{0}〕", name) : t("〔附件未复制〕"));

/** Returns a new document. Copied attachments point at their new ids with the
 * server's file metadata; every other attachment, including one with no known
 * outcome, becomes plain text so nothing references an attachment the copy does not have. */
export function rewriteForCloud(content: ContentNode, outcomes: ReadonlyMap<string, CopyOutcome>): ContentNode {
  const clone = (node: ContentNode): ContentNode => {
    const type = node.type ?? "";
    if (!attachmentTypes.has(type)) return { ...node, ...(node.content ? { content: node.content.map(clone) } : {}) };
    const id = String(node.attrs?.attachmentId ?? ""), outcome = outcomes.get(id), attrs = node.attrs ?? {}, attachment = outcome?.attachment;
    if (attachment) return { type, attrs: type === "image" || type === "inlineImage"
      ? { ...attrs, attachmentId: attachment.id, src: `/api/attachments/${attachment.id}` }
      : { ...attrs, attachmentId: attachment.id, fileName: attachment.fileName, mime: attachment.mime, size: attachment.size } };
    const kind = kindOf(type), text = placeholder(kind, kind === "file" ? (typeof attrs.fileName === "string" ? attrs.fileName : outcome?.name ?? null) : outcome?.name ?? null);
    return type === "image" || type === "fileAttachment" ? { type: "paragraph", content: [{ type: "text", text }] } : { type: "text", text };
  };
  return clone(content);
}

// ---- Flow: prepare → create → upload → write → done ---------------------------

export type CopyStep = "prepare" | "create" | "upload" | "write";
export type CopyProgress = { step: CopyStep | "done"; uploadedBytes: number; totalBytes: number; currentFile: string | null; failedCount: number };
export type CopyMissed = { kind: CopyItemKind; name: string | null };
/** How the server was left: nothing to clean, the copy was moved to trash, it had to be left alone
 * (`left`), its state could not be confirmed (`unknown`), it was deliberately kept (`kept`),
 * or requests are no longer made as the original account (`identity`). */
export type CopyCleanup = "none" | "trashed" | "left" | "unknown" | "kept" | "identity";
export type CopyResult =
  | { status: "done"; noteId: number; missed: CopyMissed[] }
  | { status: "failed"; step: CopyStep; code: string; reason: string; cleanup: CopyCleanup }
  | { status: "cancelled"; cleanup: CopyCleanup };
export type CopyDeps = {
  /** Waits for this browser's save of the note and reads its body with the attachments the body references. */
  load(noteId: number): Promise<CopySource | undefined>;
  /** Storage of the target notebook; undefined when it no longer exists. */
  target(folderId: number): Promise<"remote" | "local" | undefined>;
  create(input: { folderId: number; content: ContentNode; operationId: string; signal: AbortSignal }): Promise<{ id: number; revision: number }>;
  upload(input: { noteId: number; file: File; operationId: string; signal: AbortSignal }): Promise<CloudAttachment>;
  write(input: { noteId: number; revision: number; content: ContentNode; operationId: string; signal: AbortSignal }): Promise<{ revision: number }>;
  read(noteId: number, signal: AbortSignal): Promise<{ content: ContentNode } | undefined>;
  trash(input: { noteId: number; revision: number; signal: AbortSignal }): Promise<unknown>;
  newId(): string;
  wait(ms: number): Promise<void>;
};
/** One upload may take long on a slow link; every other request is small and must not hang the task. */
export const COPY_UPLOAD_LIMIT_MS = 180_000;
export const COPY_REQUEST_LIMIT_MS = 60_000;
const ATTEMPTS = 3;

type Failure = { kind: "cancelled" | "identity" | "definite" | "unknown"; code: string; message: string };
class StepFailure extends Error {
  constructor(public kind: Failure["kind"], public code: string, message: string) { super(message); }
}
type Info = { code: string; message: string; status?: number; identity: boolean; transient: boolean; retryAfter?: number };
type Tried<T> = { ok: true; value: T } | { ok: false; info: Info };

const detachedSignal = () => new AbortController().signal;
const backoff = (info: Info, tries: number) => Math.min(8000, Math.max(info.retryAfter ?? 0, 500 * 2 ** tries));

/** What an error from the API means for the copy. Only a failed connection, a timeout,
 * 429 and 5xx are worth retrying; anything else is a definite answer. */
function describe(error: unknown, timedOut: boolean): Info {
  const failure = error as { status?: unknown; code?: unknown; name?: string; message?: string; retryAfter?: unknown } | undefined;
  const status = typeof failure?.status === "number" ? failure.status : undefined;
  const network = timedOut || error instanceof TypeError || failure?.name === "AbortError" || failure?.name === "TimeoutError";
  const code = timedOut ? "COPY_TIMEOUT" : String(failure?.code ?? (network ? "COPY_NETWORK_ERROR" : failure?.message ?? "COPY_FAILED"));
  const identity = status === 401 || code === "IDENTITY_CHANGED" || code === "UNAUTHENTICATED";
  const message = timedOut ? t("请求超时") : network && status === undefined ? t("网络连接失败") : t(failure?.message ?? code);
  return { code, message, ...(status === undefined ? {} : { status }), identity, transient: !identity && (network || status === 408 || status === 429 || (status ?? 0) >= 500 || (status === 202 && code === "OPERATION_PENDING")), ...(typeof failure?.retryAfter === "number" ? { retryAfter: failure.retryAfter } : {}) };
}
const asFailure = (error: unknown): Failure => error instanceof StepFailure ? error
  : { kind: "definite", code: (error as { code?: string }).code ?? (error as Error).message ?? "COPY_FAILED", message: t((error as Error).message ?? "") };

/** One request under a time limit. Cancelling the task aborts the request. */
async function tryOnce<T>(task: { signal: AbortSignal; limitMs: number }, call: (signal: AbortSignal) => Promise<T>): Promise<Tried<T>> {
  if (task.signal.aborted) return { ok: false, info: { code: "COPY_CANCELLED", message: "", identity: false, transient: false } };
  const controller = new AbortController();
  let timedOut = false;
  const stop = () => controller.abort();
  task.signal.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, task.limitMs);
  try { return { ok: true, value: await call(controller.signal) }; }
  catch (error) {
    if (task.signal.aborted) return { ok: false, info: { code: "COPY_CANCELLED", message: "", identity: false, transient: false } };
    return { ok: false, info: describe(error, timedOut) };
  } finally { clearTimeout(timer); task.signal.removeEventListener("abort", stop); }
}
async function request<T>(deps: CopyDeps, task: { signal: AbortSignal; limitMs: number }, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
  let last: Info | undefined;
  for (let tries = 0; tries < ATTEMPTS; tries++) {
    const tried = await tryOnce(task, call);
    if (tried.ok) return tried.value;
    last = tried.info;
    if (task.signal.aborted) throw new StepFailure("cancelled", "COPY_CANCELLED", "");
    if (tried.info.identity) throw new StepFailure("identity", tried.info.code, tried.info.message);
    if (!tried.info.transient) throw new StepFailure("definite", tried.info.code, tried.info.message);
    if (tries < ATTEMPTS - 1) await deps.wait(backoff(tried.info, tries));
  }
  throw new StepFailure("unknown", last!.code, last!.message);
}
/** Answers the server gives when it has already recorded an upload under this id as failed and discarded its object. */
const discardedUpload = new Set(["UPLOAD_ABORTED", "UPLOAD_COMMIT_REJECTED", "R2_WRITE_FAILED"]);

/** Retries keep the id fixed, so a lost response can never duplicate an attachment. The one
 * exception is an upload the server has recorded as failed: it refuses that id for good, and the
 * discarded attempt cannot have left an attachment behind, so the last attempt takes a new id. */
async function uploadOne(deps: CopyDeps, signal: AbortSignal, input: { noteId: number; operationId: string; file: File }): Promise<{ ok: true; value: CloudAttachment } | { ok: false; failure: Failure }> {
  const failed = (failure: Failure) => ({ ok: false as const, failure });
  let last: Info | undefined, replaced = false;
  for (let tries = 0; tries < ATTEMPTS; tries++) {
    const tried = await tryOnce({ signal, limitMs: COPY_UPLOAD_LIMIT_MS }, requestSignal => deps.upload({ ...input, operationId: replaced ? deps.newId() : input.operationId, signal: requestSignal }));
    if (tried.ok) return tried;
    last = tried.info;
    if (signal.aborted) return failed({ kind: "cancelled", code: "COPY_CANCELLED", message: "" });
    if (tried.info.identity) return failed({ kind: "identity", code: tried.info.code, message: tried.info.message });
    if (!tried.info.transient) {
      if (tries > 0 && !replaced && tried.info.status === 409 && discardedUpload.has(tried.info.code)) replaced = true;
      else return failed({ kind: "definite", code: tried.info.code, message: tried.info.message });
    }
    if (tries < ATTEMPTS - 1) await deps.wait(backoff(tried.info, tries));
  }
  return failed({ kind: "unknown", code: last!.code, message: last!.message });
}
const failure = (step: CopyStep, stop: Failure, cleanup: CopyCleanup): CopyResult => ({ status: "failed", step, code: stop.code, reason: stop.message, cleanup });
const placeholderTitle = (title: string) => t("复制未完成：{0}", title || t("未命名笔记"));
const placeholderBody = (prepared: PreparedCopy): ContentNode => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: placeholderTitle(prepared.title) }] }] });

export async function runCopyToCloud(input: { noteId: number; folderId: number }, deps: CopyDeps, hooks: { signal: AbortSignal; onProgress?: (progress: CopyProgress) => void }): Promise<CopyResult> {
  const progress: CopyProgress = { step: "prepare", uploadedBytes: 0, totalBytes: 0, currentFile: null, failedCount: 0 };
  const emit = (patch: Partial<CopyProgress>) => { Object.assign(progress, patch); hooks.onProgress?.({ ...progress }); };
  emit({});
  // 1. Prepare reads this browser only. Nothing is sent before the body is known to be copyable.
  let prepared: PreparedCopy;
  try {
    if ((await deps.target(input.folderId)) !== "remote") throw new CopyError("COPY_TARGET_UNAVAILABLE", t("目标笔记本已不是云端笔记本，无法复制"));
    prepared = prepareCopy(await deps.load(input.noteId));
  } catch (error) {
    if (hooks.signal.aborted) return { status: "cancelled", cleanup: "none" };
    return failure("prepare", asFailure(error), "none");
  }
  if (hooks.signal.aborted) return { status: "cancelled", cleanup: "none" };
  const outcomes = new Map<string, CopyOutcome>(prepared.items.map(item => [item.id, { kind: item.kind, name: item.name }]));
  const missed = (): CopyMissed[] => [...outcomes.values()].filter(outcome => !outcome.attachment).map(({ kind, name }) => ({ kind, name }));
  const pending = prepared.items.filter(item => item.source);
  // Only attachments known not to be copied count here; one still waiting for its turn does not.
  let missedCount = prepared.items.length - pending.length;
  // Every operation id is fixed here, so a retry can never create a second note or attachment.
  const createId = deps.newId();
  const uploadIds = new Map(pending.map(item => [item.id, deps.newId()] as const));
  const writeId = deps.newId();

  // 2. Create. Without uploads the request already carries the final body, so the copy is complete in one step.
  emit({ step: "create", totalBytes: prepared.totalBytes, failedCount: missedCount });
  const createBody = pending.length ? placeholderBody(prepared) : rewriteForCloud(prepared.content, outcomes);
  const createNote = (task: { signal: AbortSignal; limitMs: number }) => request(deps, task, signal => deps.create({ folderId: input.folderId, operationId: createId, signal, content: createBody }));
  let note: { id: number; revision: number };
  try { note = await createNote({ signal: hooks.signal, limitMs: COPY_REQUEST_LIMIT_MS }); }
  catch (error) {
    const stop = asFailure(error);
    if (stop.kind === "identity") return failure("create", stop, "identity");
    if (stop.kind === "cancelled") {
      // The request may already have created the note. Asked again under its own id, the server answers
      // with that note instead of creating another one; only then is there something to remove.
      const confirmed = await createNote({ signal: detachedSignal(), limitMs: COPY_REQUEST_LIMIT_MS }).then(value => ({ value }), reason => ({ reason }));
      if ("reason" in confirmed) return { status: "cancelled", cleanup: asFailure(confirmed.reason).kind === "identity" ? "identity" : "unknown" };
      return { status: "cancelled", cleanup: await trashCopy(deps, confirmed.value) };
    }
    // A refusal means no note was created. A connection that stayed silent may still have created one.
    return failure("create", stop, stop.kind === "definite" ? "none" : "unknown");
  }
  if (!pending.length) {
    emit({ step: "done" });
    return { status: "done", noteId: note.id, missed: missed() };
  }

  // 3. Upload one attachment at a time. A failure only removes that attachment from the copy.
  for (const item of pending) {
    emit({ step: "upload", currentFile: item.source!.fileName });
    const source = item.source!;
    const copied = await uploadOne(deps, hooks.signal, { noteId: note.id, operationId: uploadIds.get(item.id)!, file: new File([source.blob], source.fileName, { type: source.mime }) });
    if (copied.ok) outcomes.set(item.id, { kind: item.kind, name: item.name, attachment: copied.value });
    else {
      // An attachment that cannot be copied is marked and skipped. A lost account stops everything.
      if (copied.failure.kind === "identity") return failure("upload", copied.failure, "identity");
      if (copied.failure.kind === "cancelled") return { status: "cancelled", cleanup: await trashCopy(deps, note) };
      missedCount++;
    }
    emit({ uploadedBytes: progress.uploadedBytes + source.size, failedCount: missedCount });
  }

  // 4. Replace the placeholder with the final body, written against the revision the note was created with.
  emit({ step: "write", currentFile: null });
  const content = rewriteForCloud(prepared.content, outcomes), placeholder = placeholderBody(prepared);
  try {
    note.revision = (await request(deps, { signal: hooks.signal, limitMs: COPY_REQUEST_LIMIT_MS }, signal => deps.write({ noteId: note.id, revision: note.revision, content, operationId: writeId, signal }))).revision;
  } catch (error) {
    let stop = asFailure(error);
    const stopped = stop.kind === "cancelled";
    if (stopped) {
      // The write may already have landed. Confirm it under its own id; a confirmed copy is simply removed.
      const confirmed = await request(deps, { signal: detachedSignal(), limitMs: COPY_REQUEST_LIMIT_MS }, signal => deps.write({ noteId: note.id, revision: note.revision, content, operationId: writeId, signal })).then(value => ({ value }), reason => ({ reason }));
      if (!("reason" in confirmed)) return { status: "cancelled", cleanup: await trashCopy(deps, { id: note.id, revision: confirmed.value.revision }) };
      stop = asFailure(confirmed.reason);
    }
    const outcome = await afterFailedWrite(deps, note, content, placeholder, stop);
    if (stopped) return { status: "cancelled", cleanup: outcome === "copied" ? await trashCopy(deps, { id: note.id, revision: note.revision + 1 }) : outcome };
    if (outcome === "copied") {
      emit({ step: "done" });
      return { status: "done", noteId: note.id, missed: missed() };
    }
    return failure("write", stop, outcome);
  }
  emit({ step: "done" });
  return { status: "done", noteId: note.id, missed: missed() };
}

/** Object key order is an artefact of serialisation; it must not decide whether two bodies are the same. */
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, (item as Record<string, unknown>)[key]])) : item);

/** What becomes of the copy when its body could not be written. The body must reach the server, so a copy
 * without it is removed; but only what this task created is ever deleted, and only once that is known.
 * "copied" means the write landed after all and only its answer was lost. */
async function afterFailedWrite(deps: CopyDeps, note: { id: number; revision: number }, content: ContentNode, placeholder: ContentNode, stop: Failure): Promise<CopyCleanup | "copied"> {
  if (stop.kind === "identity") return "identity";
  if (stop.kind === "definite") {
    // The copy was changed elsewhere or is in the trash. What this task did not write is neither overwritten nor deleted.
    return stop.code === "REVISION_CONFLICT" || stop.code === "NOTE_IN_TRASH" ? "kept" : trashCopy(deps, note);
  }
  // The connection never answered. Read the copy back before deciding whether one exists.
  const landed = await confirmWrite(deps, note.id, content, placeholder);
  return landed === "written" ? "copied" : landed === "placeholder" ? trashCopy(deps, note) : landed === "other" ? "kept" : landed;
}

/** The only honest source for an unanswered write is the note itself. */
async function confirmWrite(deps: CopyDeps, noteId: number, content: ContentNode, placeholder: ContentNode): Promise<"written" | "placeholder" | "other" | "unknown" | "identity"> {
  let current: { content: ContentNode } | undefined;
  try { current = await request(deps, { signal: detachedSignal(), limitMs: COPY_REQUEST_LIMIT_MS }, signal => deps.read(noteId, signal)); }
  catch (error) { return asFailure(error).kind === "identity" ? "identity" : "unknown"; }
  if (!current) return "unknown";
  const seen = canonical(current.content);
  if (seen === canonical(content)) return "written";
  return seen === canonical(placeholder) ? "placeholder" : "other";
}

/** Runs after the task was stopped, so it is never cancelled itself. It is a request made as the
 * original account or not at all; once that account is gone nothing is deleted. */
async function trashCopy(deps: CopyDeps, note: { id: number; revision: number }): Promise<CopyCleanup> {
  try {
    await request(deps, { signal: detachedSignal(), limitMs: COPY_REQUEST_LIMIT_MS }, signal => deps.trash({ noteId: note.id, revision: note.revision, signal }));
    return "trashed";
  } catch (error) {
    const stop = asFailure(error);
    return stop.kind === "identity" ? "identity" : stop.code === "NOTE_NOT_FOUND" ? "trashed" : "left";
  }
}

// ---- One copy at a time --------------------------------------------------------

export type ActiveCopy = { abort(): void; finished: Promise<CopyResult> };
let activeCopy: ActiveCopy | undefined;
export const copyInProgress = () => activeCopy !== undefined;
/** Returns the function that marks the copy finished. Two tasks at once could not each clean up after themselves. */
export function beginActiveCopy(task: ActiveCopy): () => void {
  if (activeCopy) throw new CopyError("COPY_IN_PROGRESS", t("已有一个复制正在进行，请等它结束"));
  activeCopy = task;
  return () => { if (activeCopy === task) activeCopy = undefined; };
}
/** Called before the account changes. A running copy must stop, and clean up, while requests are still
 * made as the account that started it. Returns whether a copy was stopped; nothing runs when none was. */
export async function settleActiveCopy(confirm: () => boolean): Promise<boolean> {
  const task = activeCopy;
  if (!task || !confirm()) return false;
  task.abort();
  await task.finished;
  return true;
}
