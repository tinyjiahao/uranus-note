import { expect, it, vi } from "vitest";
import { COPY_UPLOAD_LIMIT_MS, beginActiveCopy, prepareCopy, rewriteForCloud, runCopyToCloud, settleActiveCopy, type CopyDeps, type CopyResult, type CopyOutcome, type CopyProgress, type CopySource, type CopySourceAttachment } from "../../src/local/copyToRemote";
import { validateAndDeriveContent, ContentValidationError } from "../../shared/content";
import { MAX_FILE_BYTES } from "../../shared/files";
import type { ContentNode } from "../../shared/dto";
import { english } from "../../src/state/messages";

const pngBytes = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: "image/png" });
const stored = (id: string, fileName: string, mime: string, blob: Blob, size = blob.size): CopySourceAttachment => ({ id, fileName, mime, size, blob });
const uploaded = (kind: CopyOutcome["kind"], name: string, id: string, mime: string, size: number): CopyOutcome => ({ kind, name, attachment: { id, fileName: name, mime, size } });
const missed = (kind: CopyOutcome["kind"], name: string | null): CopyOutcome => ({ kind, name });
const text = (value: string): ContentNode => ({ type: "text", text: value });
const image = (id: string) => ({ type: "image", attrs: { attachmentId: id, src: `/api/attachments/${id}`, imageAlign: "center" } });
const file = (id: string, name: string) => ({ type: "fileAttachment", attrs: { attachmentId: id, fileName: name, mime: "application/pdf", size: 300, display: "card" } });
const keptParagraph: ContentNode = { type: "paragraph", content: [{ type: "text", text: "kept", marks: [{ type: "bold" }] }, { type: "hardBreak" }] };

it("rewrites every uploaded attachment to the new id and keeps the other attributes", () => {
  const content: ContentNode = { type: "doc", content: [
    { type: "paragraph", content: [text("Title")] },
    image("local-a"),
    { type: "paragraph", content: [text("See "), { type: "inlineImage", attrs: { attachmentId: "local-b", src: "/api/attachments/local-b", alt: "chart", width: 120 } }, text(" here")] },
    { type: "listItem", content: [{ type: "paragraph", content: [{ type: "inlineFile", attrs: { attachmentId: "local-c", fileName: "spec.pdf", mime: "application/pdf", size: 300 } }] }] },
    file("local-c", "spec.pdf"),
  ] };
  const copy = rewriteForCloud(content, new Map([
    ["local-a", uploaded("image", "photo.png", "new-a", "image/png", 8)],
    ["local-b", uploaded("image", "chart.png", "new-b", "image/png", 8)],
    ["local-c", uploaded("file", "spec.pdf", "new-c", "application/pdf", 300)],
  ]));
  expect(copy.content?.[1]).toEqual({ type: "image", attrs: { attachmentId: "new-a", src: "/api/attachments/new-a", imageAlign: "center" } });
  expect(copy.content?.[2]).toEqual({ type: "paragraph", content: [text("See "), { type: "inlineImage", attrs: { attachmentId: "new-b", src: "/api/attachments/new-b", alt: "chart", width: 120 } }, text(" here")] });
  // One attachment referenced in several places keeps pointing at one new id.
  expect(copy.content?.[3]).toEqual({ type: "listItem", content: [{ type: "paragraph", content: [{ type: "inlineFile", attrs: { attachmentId: "new-c", fileName: "spec.pdf", mime: "application/pdf", size: 300 } }] }] });
  // File metadata follows the server's record; display is kept.
  expect(copy.content?.[4]).toEqual({ type: "fileAttachment", attrs: { attachmentId: "new-c", fileName: "spec.pdf", mime: "application/pdf", size: 300, display: "card" } });
  expect(content.content?.[1]).toEqual(image("local-a"));
  expect(validateAndDeriveContent(copy).attachmentIds).toEqual(["new-a", "new-b", "new-c"]);
});

it("takes file name, type and size of a copied file from the server record, which may differ from the node", () => {
  const copy = rewriteForCloud({ type: "doc", content: [file("local-a", "spec.pdf")] }, new Map([["local-a", uploaded("file", "spec (1).pdf", "new-a", "application/pdf", 301)]]));
  expect(copy.content?.[0]).toEqual({ type: "fileAttachment", attrs: { attachmentId: "new-a", fileName: "spec (1).pdf", mime: "application/pdf", size: 301, display: "card" } });
});

it("replaces a block attachment that was not copied with a plain paragraph at the same position", () => {
  const copy = rewriteForCloud({ type: "doc", content: [
    { type: "paragraph", content: [text("Title")] },
    image("local-a"), file("local-b", "report.pdf"), image("local-c"),
    { type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [{ type: "paragraph" }, image("local-a")] }] }] },
  ] }, new Map([["local-a", missed("image", "photo.png")], ["local-b", missed("file", "report.pdf")], ["local-c", missed("image", null)]]));
  expect(copy.content?.slice(1, 4)).toEqual([
    { type: "paragraph", content: [text("〔图片未复制：photo.png〕")] },
    { type: "paragraph", content: [text("〔附件未复制：report.pdf〕")] },
    { type: "paragraph", content: [text("〔图片未复制〕")] },
  ]);
  expect(copy.content?.[4]).toEqual({ type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [{ type: "paragraph" }, { type: "paragraph", content: [text("〔图片未复制：photo.png〕")] }] }] }] });
  expect(validateAndDeriveContent(copy).attachmentIds).toEqual([]);
});

it("replaces an inline attachment that was not copied with a text node and leaves the rest of the paragraph alone", () => {
  const copy = rewriteForCloud({ type: "doc", content: [
    { type: "paragraph", content: [text("Before "), { type: "inlineImage", attrs: { attachmentId: "local-a", src: "/api/attachments/local-a", alt: "", width: 80 } }, text(" middle "), { type: "inlineFile", attrs: { attachmentId: "local-b", fileName: "notes.txt", mime: "text/plain", size: 5 } }, { type: "noteLink", attrs: { noteId: 7, title: "Other" } }, text(" after")] },
    { type: "paragraph", content: [{ type: "text", text: "kept", marks: [{ type: "bold" }] }, { type: "hardBreak" }] },
  ] }, new Map([["local-a", missed("image", null)], ["local-b", missed("file", "notes.txt")]]));
  expect(copy.content?.[0]).toEqual({ type: "paragraph", content: [text("Before "), text("〔图片未复制〕"), text(" middle "), text("〔附件未复制：notes.txt〕"), { type: "noteLink", attrs: { noteId: 7, title: "Other" } }, text(" after")] });
  expect(copy.content?.[1]).toEqual(keptParagraph);
  expect(validateAndDeriveContent(copy).attachmentIds).toEqual([]);
});

it("never leaves a reference to an attachment whose outcome is unknown", () => {
  const copy = rewriteForCloud({ type: "doc", content: [image("local-a"), { type: "paragraph", content: [{ type: "inlineFile", attrs: { attachmentId: "local-b", fileName: "x.txt", mime: "text/plain", size: 1 } }] }] }, new Map());
  expect(JSON.stringify(copy)).not.toContain("local-");
  expect(copy.content?.[0]).toEqual({ type: "paragraph", content: [text("〔图片未复制〕")] });
  expect(copy.content?.[1]).toEqual({ type: "paragraph", content: [text("〔附件未复制：x.txt〕")] });
});

it("prepares the body and lists each referenced attachment once, marking the ones this browser cannot supply", () => {
  const source: CopySource = { contentSchemaVersion: 15, attachments: new Map([
    ["local-a", stored("local-a", "photo.png", "image/png", pngBytes)],
    ["local-b", stored("local-b", "notes.txt", "text/plain", new Blob(["hello"]), 5)],
    ["local-c", undefined],
    ["local-d", stored("local-d", "clip.mp4", "video/mp4", new Blob(["x"]))],
    ["local-e", stored("local-e", "huge.txt", "text/plain", new Blob(["x"]), MAX_FILE_BYTES + 1)],
    ["local-f", stored("local-f", "odd.txt", "text/plain", new Blob(["xx"]), 5)],
  ]), content: { type: "doc", content: [
    { type: "paragraph", content: [text("Title")] },
    image("local-a"),
    { type: "paragraph", content: [{ type: "inlineFile", attrs: { attachmentId: "local-b", fileName: "notes.txt", mime: "text/plain", size: 5 } }, { type: "inlineImage", attrs: { attachmentId: "local-a", src: "/api/attachments/local-a", alt: "" } }, text("Body text")] },
    image("local-c"), image("local-d"), image("local-e"), image("local-f"),
  ] } };
  const prepared = prepareCopy(source);
  expect(prepared.title).toBe("Title");
  expect(prepared.charCount).toBe(Array.from("Title\nnotes.txtBody text").length);
  expect(prepared.items).toEqual([
    { id: "local-a", kind: "image", name: "photo.png", source: source.attachments.get("local-a") },
    { id: "local-b", kind: "file", name: "notes.txt", source: source.attachments.get("local-b") },
    { id: "local-c", kind: "image", name: null, source: null },
    { id: "local-d", kind: "image", name: "clip.mp4", source: null },
    { id: "local-e", kind: "image", name: "huge.txt", source: null },
    { id: "local-f", kind: "image", name: "odd.txt", source: null },
  ]);
  expect(prepared.totalBytes).toBe(13);
});

it("reports a browser without the body and a body that cannot be validated", () => {
  expect(() => prepareCopy(undefined)).toThrow(expect.objectContaining({ code: "LOCAL_CONTENT_MISSING" }));
  expect(() => prepareCopy({ contentSchemaVersion: 15, attachments: new Map(), content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "iframe" }] }] } })).toThrow(ContentValidationError);
  expect(() => prepareCopy({ contentSchemaVersion: 99, attachments: new Map(), content: { type: "doc", content: [{ type: "paragraph" }] } })).toThrow(ContentValidationError);
  const source: CopySource = { contentSchemaVersion: 15, attachments: new Map(), content: { type: "doc", content: [{ type: "paragraph" }] } };
  expect(prepareCopy(source).items).toEqual([]);
  expect(prepareCopy(source).title).toBe("");
});

// ---- The copy flow, driven through a fake API ---------------------------------

type Call = { kind: "create" | "upload" | "write" | "read" | "trash"; [key: string]: unknown };
const REQUEST_KINDS = {
  create: (input: Parameters<CopyDeps["create"]>[0]) => ({ folderId: input.folderId, content: input.content, operationId: input.operationId }),
  upload: (input: Parameters<CopyDeps["upload"]>[0]) => ({ noteId: input.noteId, name: input.file.name, type: input.file.type, size: input.file.size, operationId: input.operationId }),
  write: (input: Parameters<CopyDeps["write"]>[0]) => ({ noteId: input.noteId, revision: input.revision, content: input.content, operationId: input.operationId }),
  read: (noteId: number) => ({ noteId }),
  trash: (input: Parameters<CopyDeps["trash"]>[0]) => ({ noteId: input.noteId, revision: input.revision }),
};
type Harness = { deps: CopyDeps; calls: Call[]; of: (kind: Call["kind"]) => Call[]; written?: ContentNode };
/** A fake API. Every request is recorded before it runs, whether it is the default or a replacement
 * supplied by `override`, so a test can count attempts that failed as well as those that succeeded. */
function harness(source: CopySource | undefined, override: (base: CopyDeps) => Partial<CopyDeps> = () => ({})): Harness {
  const calls: Call[] = [];
  let sequence = 0;
  const base: CopyDeps = {
    load: async () => source,
    target: async () => "remote",
    create: async () => ({ id: 501, revision: 1 }),
    upload: async ({ file }) => ({ id: `new-${file.name}`, fileName: file.name, mime: file.type, size: file.size }),
    write: async ({ revision }) => ({ revision: revision + 1 }),
    read: async () => ({ content: placeholderFor(attachmentBody) }),
    trash: async () => undefined,
    newId: () => `op-${++sequence}`,
    wait: async () => {},
  };
  const replaced = override(base);
  const recording = Object.fromEntries((Object.keys(REQUEST_KINDS) as Array<keyof typeof REQUEST_KINDS>).map(kind => [kind, (input: unknown) => {
    calls.push({ kind, ...REQUEST_KINDS[kind](input as never) });
    return ((replaced[kind] ?? base[kind]) as (value: unknown) => unknown)(input);
  }]));
  return { deps: { ...base, ...replaced, ...recording }, calls, of: kind => calls.filter(call => call.kind === kind) };
}
const httpError = (status: number, code: string, message = code) => Object.assign(new Error(message), { status, code });
const networkError = () => new TypeError("Failed to fetch");
const aborted = () => new DOMException("The user aborted a request.", "AbortError");
const placeholderFor = (content: ContentNode) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: `复制未完成：${(content.content?.[0]?.content?.[0]?.text as string | undefined) || "未命名笔记"}` }] }] });
const attachmentBody: ContentNode = { type: "doc", content: [
  { type: "paragraph", content: [text("Title")] },
  { type: "paragraph", content: [text("Body")] },
  image("local-a"),
  { type: "paragraph", content: [{ type: "inlineFile", attrs: { attachmentId: "local-b", fileName: "notes.txt", mime: "text/plain", size: 5 } }] },
] };
const sourceWith = (attachments: Array<[string, CopySourceAttachment | undefined]>, content: ContentNode = attachmentBody): CopySource => ({ contentSchemaVersion: 15, attachments: new Map(attachments), content });
const withBoth = () => sourceWith([["local-a", stored("local-a", "photo.png", "image/png", pngBytes)], ["local-b", stored("local-b", "notes.txt", "text/plain", new Blob(["hello"]))]]);
const onlyPhoto = () => sourceWith([["local-a", stored("local-a", "photo.png", "image/png", pngBytes)]], { type: "doc", content: [{ type: "paragraph", content: [text("Title")] }, image("local-a")] });
async function run(deps: CopyDeps, signal = new AbortController().signal, folderId = 3, noteId = 12) {
  const events: CopyProgress[] = [];
  const result = await runCopyToCloud({ noteId, folderId }, deps, { signal, onProgress: progress => events.push({ ...progress }) });
  return { result, events };
}
const kinds = (h: Harness) => h.calls.map(call => call.kind);
const uploadedIds = (h: Harness) => h.of("upload").map(call => call.operationId);
/** Answers each upload attempt from a script; anything left unscripted is an error. */
const scriptedUpload = (outcomes: Array<Error | "ok">) => (): Partial<CopyDeps> => ({
  upload: async ({ file }) => {
    const outcome = outcomes.shift();
    if (outcome !== "ok") throw outcome ?? new Error("unexpected upload attempt");
    return { id: `new-${file.name}`, fileName: file.name, mime: file.type, size: file.size };
  },
});

// ---- Main path ----------------------------------------------------------------

it("creates a note without attachments in one request that already carries the final body", async () => {
  const body: ContentNode = { type: "doc", content: [{ type: "paragraph", content: [text("Title")] }, { type: "paragraph", content: [text("Body")] }] };
  const h = harness(sourceWith([], body));
  const { result, events } = await run(h.deps);
  expect(result).toEqual({ status: "done", noteId: 501, missed: [] });
  expect(kinds(h)).toEqual(["create"]);
  expect(h.of("create")[0]).toMatchObject({ folderId: 3, operationId: "op-1", content: body });
  expect(events.at(-1)).toMatchObject({ step: "done", uploadedBytes: 0, totalBytes: 0, failedCount: 0 });
});

it("creates a recognisable placeholder, uploads each attachment once to the new note, then writes the body once", async () => {
  const h = harness(withBoth());
  const { result, events } = await run(h.deps);
  expect(result).toEqual({ status: "done", noteId: 501, missed: [] });
  expect(kinds(h)).toEqual(["create", "upload", "upload", "write"]);
  expect(h.of("create")[0]).toMatchObject({ folderId: 3, operationId: "op-1", content: { type: "doc", content: [{ type: "paragraph", content: [text("复制未完成：Title")] }] } });
  expect(h.of("upload")).toEqual([
    { kind: "upload", noteId: 501, name: "photo.png", type: "image/png", size: 8, operationId: "op-2" },
    { kind: "upload", noteId: 501, name: "notes.txt", type: "text/plain", size: 5, operationId: "op-3" },
  ]);
  // The body is written against the revision the note was created with, under an id fixed when the task started.
  expect(h.of("write")[0]).toMatchObject({ noteId: 501, revision: 1, operationId: "op-4", content: { type: "doc", content: [
    { type: "paragraph", content: [text("Title")] }, { type: "paragraph", content: [text("Body")] },
    { type: "image", attrs: { attachmentId: "new-photo.png", src: "/api/attachments/new-photo.png" } },
    { type: "paragraph", content: [{ type: "inlineFile", attrs: { attachmentId: "new-notes.txt", fileName: "notes.txt", mime: "text/plain", size: 5 } }] },
  ] } });
  expect(events.map(event => event.step)).toEqual(["prepare", "create", "upload", "upload", "upload", "upload", "write", "done"]);
  expect(events.filter(event => event.step === "upload").map(event => [event.currentFile, event.uploadedBytes, event.totalBytes, event.failedCount])).toEqual([["photo.png", 0, 13, 0], ["photo.png", 8, 13, 0], ["notes.txt", 8, 13, 0], ["notes.txt", 13, 13, 0]]);
});

it("names the placeholder after the body title, or 未命名笔记 when the title is empty", async () => {
  const untitled: ContentNode = { type: "doc", content: [{ type: "paragraph" }, image("local-a")] };
  const h = harness(sourceWith([["local-a", stored("local-a", "photo.png", "image/png", pngBytes)]], untitled));
  expect((await run(h.deps)).result.status).toBe("done");
  expect(h.of("create")[0]).toMatchObject({ content: { type: "doc", content: [{ type: "paragraph", content: [text("复制未完成：未命名笔记")] }] } });
});

it("an attachment this browser cannot supply becomes a placeholder and is reported without blocking", async () => {
  const h = harness(sourceWith([["local-a", undefined], ["local-b", stored("local-b", "notes.txt", "text/plain", new Blob(["hello"]))]]));
  const { result, events } = await run(h.deps);
  expect(result).toEqual({ status: "done", noteId: 501, missed: [{ kind: "image", name: null }] });
  expect(h.of("upload")).toHaveLength(1);
  expect(events.find(event => event.step === "create")).toMatchObject({ failedCount: 1 });
  const written = JSON.stringify(h.of("write")[0]?.content);
  expect(written).toContain("〔图片未复制〕");
  expect(written).toContain("new-notes.txt");
});

// ---- Upload and create retries ------------------------------------------------

it("retries a failed upload under the same id, then leaves a placeholder while the rest of the note is still copied", async () => {
  const h = harness(withBoth(), scriptedUpload([httpError(500, "INTERNAL"), httpError(500, "INTERNAL"), httpError(500, "INTERNAL"), "ok"]));
  const { result, events } = await run(h.deps);
  expect(result).toEqual({ status: "done", noteId: 501, missed: [{ kind: "image", name: "photo.png" }] });
  expect(h.of("upload").map(call => [call.name, call.operationId])).toEqual([["photo.png", "op-2"], ["photo.png", "op-2"], ["photo.png", "op-2"], ["notes.txt", "op-3"]]);
  const written = JSON.stringify(h.of("write")[0]?.content);
  expect(written).toContain("〔图片未复制：photo.png〕");
  expect(written).toContain("new-notes.txt");
  expect(events.filter(event => event.step === "upload").map(event => event.failedCount)).toEqual([0, 1, 1, 1]);
});

it("copies an attachment whose first attempt failed temporarily", async () => {
  const h = harness(onlyPhoto(), scriptedUpload([httpError(503, "R2_WRITE_FAILED"), "ok"]));
  expect((await run(h.deps)).result).toEqual({ status: "done", noteId: 501, missed: [] });
  expect(uploadedIds(h)).toEqual(["op-2", "op-2"]);
});

it("uses a new id for the last attempt only when the server reports that it discarded the earlier one", async () => {
  const h = harness(onlyPhoto(), scriptedUpload([httpError(503, "R2_WRITE_FAILED"), httpError(409, "UPLOAD_ABORTED"), "ok"]));
  expect((await run(h.deps)).result).toEqual({ status: "done", noteId: 501, missed: [] });
  expect(uploadedIds(h)).toEqual(["op-2", "op-2", "op-4"]);
});

it("keeps the same id when the server has not discarded the earlier attempt", async () => {
  const same = harness(onlyPhoto(), scriptedUpload([httpError(500, "INTERNAL"), httpError(500, "INTERNAL"), "ok"]));
  expect((await run(same.deps)).result.status).toBe("done");
  expect(uploadedIds(same)).toEqual(["op-2", "op-2", "op-2"]);
  const other = harness(onlyPhoto(), scriptedUpload([httpError(500, "INTERNAL"), httpError(409, "OPERATION_PAYLOAD_MISMATCH")]));
  expect((await run(other.deps)).result).toMatchObject({ status: "done", missed: [{ kind: "image", name: "photo.png" }] });
  expect(uploadedIds(other)).toHaveLength(2);
});

it("does not retry an upload the server refused for a reason that will not change", async () => {
  const h = harness(onlyPhoto(), scriptedUpload([httpError(415, "INVALID_FILE_SIGNATURE")]));
  expect((await run(h.deps)).result).toMatchObject({ status: "done", missed: [{ kind: "image", name: "photo.png" }] });
  expect(h.of("upload")).toHaveLength(1);
});

it("abandons an upload that exceeds its time limit", async () => {
  vi.useFakeTimers();
  try {
    const h = harness(onlyPhoto(), () => ({ upload: input => new Promise((_resolve, reject) => input.signal.addEventListener("abort", () => reject(aborted()), { once: true })) }));
    const running = run(h.deps);
    for (let index = 0; index < 3; index++) await vi.advanceTimersByTimeAsync(COPY_UPLOAD_LIMIT_MS);
    const { result } = await running;
    expect(h.of("upload")).toHaveLength(3);
    expect(result).toMatchObject({ status: "done", missed: [{ kind: "image", name: "photo.png" }] });
    expect(JSON.stringify(h.of("write")[0]?.content)).toContain("〔图片未复制：photo.png〕");
  } finally { vi.useRealTimers(); }
});

it("retries a create whose response was lost under the same id, so only one note exists", async () => {
  const h = harness(withBoth(), () => ({ create: async () => { if (h.of("create").length === 1) throw networkError(); return { id: 501, revision: 1 }; } }));
  expect((await run(h.deps)).result.status).toBe("done");
  expect(h.of("create").map(call => call.operationId)).toEqual(["op-1", "op-1"]);
});

it("a create the server refuses for good sends nothing else and reports that no copy exists", async () => {
  const h = harness(withBoth(), () => ({ create: async () => { throw httpError(404, "FOLDER_NOT_FOUND", "文件夹不存在"); } }));
  expect((await run(h.deps)).result).toEqual({ status: "failed", step: "create", code: "FOLDER_NOT_FOUND", reason: "文件夹不存在", cleanup: "none" });
  expect(kinds(h)).toEqual(["create"]);
});

it("a create that stays unreachable after three attempts reports that a placeholder note may exist", async () => {
  const h = harness(withBoth(), () => ({ create: async () => { throw networkError(); } }));
  expect((await run(h.deps)).result).toEqual({ status: "failed", step: "create", code: "COPY_NETWORK_ERROR", reason: "网络连接失败", cleanup: "unknown" });
  expect(h.of("create")).toHaveLength(3);
  expect(kinds(h).filter(kind => kind !== "create")).toEqual([]);
});

// ---- Writing the body: confirmation and cleanup --------------------------------

it("a write that never gets through is confirmed by reading the note back, then the incomplete copy is moved to trash", async () => {
  const h = harness(withBoth(), () => ({ write: async () => { throw networkError(); } }));
  expect((await run(h.deps)).result).toEqual({ status: "failed", step: "write", code: "COPY_NETWORK_ERROR", reason: "网络连接失败", cleanup: "trashed" });
  expect(kinds(h)).toEqual(["create", "upload", "upload", "write", "write", "write", "read", "trash"]);
  expect(h.of("write").every(call => call.operationId === "op-4")).toBe(true);
  expect(h.of("trash")).toEqual([{ kind: "trash", noteId: 501, revision: 1 }]);
});

it("counts a write as copied when its response was lost but the note holds the final body", async () => {
  const h = harness(withBoth(), base => ({
    write: async input => { h.written = input.content; throw networkError(); },
    read: async () => ({ content: h.written! }),
  }));
  expect((await run(h.deps)).result).toEqual({ status: "done", noteId: 501, missed: [] });
  expect(kinds(h)).toEqual(["create", "upload", "upload", "write", "write", "write", "read"]);
});

it("leaves the note alone and says so when the outcome of a write cannot be confirmed", async () => {
  const h = harness(withBoth(), () => ({ write: async () => { throw networkError(); }, read: async () => { throw networkError(); } }));
  expect((await run(h.deps)).result).toEqual({ status: "failed", step: "write", code: "COPY_NETWORK_ERROR", reason: "网络连接失败", cleanup: "unknown" });
  expect(h.of("write")).toHaveLength(3);
  expect(h.of("trash")).toEqual([]);
});

it("neither overwrites nor deletes a copy that was changed in another tab or on another device", async () => {
  const h = harness(withBoth(), () => ({ write: async () => { throw httpError(409, "REVISION_CONFLICT", "笔记已在其他位置更新"); } }));
  expect((await run(h.deps)).result).toEqual({ status: "failed", step: "write", code: "REVISION_CONFLICT", reason: "笔记已在其他位置更新", cleanup: "kept" });
  expect(kinds(h)).toEqual(["create", "upload", "upload", "write"]);
});

it("keeps a copy whose body someone else replaced while the write was unconfirmed", async () => {
  const h = harness(withBoth(), () => ({ write: async () => { throw networkError(); }, read: async () => ({ content: { type: "doc", content: [{ type: "paragraph", content: [text("Edited elsewhere")] }] } }) }));
  expect((await run(h.deps)).result).toMatchObject({ status: "failed", step: "write", cleanup: "kept" });
  expect(h.of("trash")).toEqual([]);
});

it("moves the incomplete copy to trash when the server refuses the body for good", async () => {
  const h = harness(withBoth(), () => ({ write: async () => { throw httpError(400, "INVALID_ATTACHMENT", "正文包含不可用或属于其他笔记的附件"); } }));
  expect((await run(h.deps)).result).toEqual({ status: "failed", step: "write", code: "INVALID_ATTACHMENT", reason: "正文包含不可用或属于其他笔记的附件", cleanup: "trashed" });
  expect(kinds(h)).toEqual(["create", "upload", "upload", "write", "trash"]);
});

it("reports a cleanup that fails instead of claiming the copy was removed", async () => {
  const h = harness(withBoth(), () => ({ write: async () => { throw httpError(400, "INVALID_ATTACHMENT"); }, trash: async () => { throw httpError(409, "REVISION_CONFLICT"); } }));
  expect((await run(h.deps)).result).toMatchObject({ status: "failed", step: "write", cleanup: "left" });
  expect(h.of("trash").length).toBeGreaterThan(0);
  expect(h.of("trash").length).toBeLessThanOrEqual(3);
});

// ---- Cancelling, a changed account and refusals before anything is sent -------

/** A request that is in flight when the user cancels: the task is aborted while it waits, and it rejects only when its own signal fires. */
const inFlightCancel = (controller: AbortController) => async (input: { signal: AbortSignal }) => new Promise<never>((_resolve, reject) => {
  setTimeout(() => controller.abort(), 0);
  input.signal.addEventListener("abort", () => reject(aborted()), { once: true });
});

it("cancelling during an upload stops there, moves the new note to trash and reports what was not copied", async () => {
  const controller = new AbortController();
  const h = harness(withBoth(), () => ({ upload: inFlightCancel(controller) }));
  expect((await run(h.deps, controller.signal)).result).toEqual({ status: "cancelled", cleanup: "trashed" });
  expect(kinds(h)).toEqual(["create", "upload", "trash"]);
  expect(h.of("trash")).toEqual([{ kind: "trash", noteId: 501, revision: 1 }]);
});

it("cancelling before anything was created leaves no trace on the server", async () => {
  const controller = new AbortController();
  const h = harness(withBoth(), () => ({ load: async () => { controller.abort(); return withBoth(); } }));
  expect((await run(h.deps, controller.signal)).result).toEqual({ status: "cancelled", cleanup: "none" });
  expect(kinds(h)).toEqual([]);
});

it("cancelling while the create request is in flight asks with the same id, then removes the note that exists", async () => {
  const controller = new AbortController();
  const h = harness(withBoth(), () => ({ create: async input => h.of("create").length === 1 ? inFlightCancel(controller)(input) : { id: 501, revision: 1 } }));
  expect((await run(h.deps, controller.signal)).result).toEqual({ status: "cancelled", cleanup: "trashed" });
  expect(h.of("create").map(call => call.operationId)).toEqual(["op-1", "op-1"]);
  expect(h.of("trash")).toEqual([{ kind: "trash", noteId: 501, revision: 1 }]);
});

it("does not claim a cleanup when a cancelled create cannot be confirmed", async () => {
  const controller = new AbortController();
  const h = harness(withBoth(), () => ({ create: async input => h.of("create").length === 1 ? inFlightCancel(controller)(input) : Promise.reject(networkError()) }));
  expect((await run(h.deps, controller.signal)).result).toEqual({ status: "cancelled", cleanup: "unknown" });
  expect(h.of("create").map(call => call.operationId)).toEqual(["op-1", "op-1", "op-1", "op-1"]);
  expect(kinds(h).filter(kind => kind !== "create")).toEqual([]);
});

it("cancelling while the body write is in flight removes the copy once the write is confirmed", async () => {
  const controller = new AbortController();
  const h = harness(withBoth(), () => ({ write: async input => h.of("write").length === 1 ? inFlightCancel(controller)(input) : { revision: input.revision + 1 } }));
  expect((await run(h.deps, controller.signal)).result).toEqual({ status: "cancelled", cleanup: "trashed" });
  // The confirmed write moved the note to revision 2; the cleanup must name that revision.
  expect(h.of("trash")).toEqual([{ kind: "trash", noteId: 501, revision: 2 }]);
});

it("cancelling while the body write is in flight falls back to reading the note back", async () => {
  const controller = new AbortController();
  const h = harness(withBoth(), () => ({ write: async input => h.of("write").length === 1 ? inFlightCancel(controller)(input) : Promise.reject(networkError()) }));
  expect((await run(h.deps, controller.signal)).result).toEqual({ status: "cancelled", cleanup: "trashed" });
  expect(kinds(h)).toEqual(["create", "upload", "upload", "write", "write", "write", "write", "read", "trash"]);
  expect(h.of("trash")).toEqual([{ kind: "trash", noteId: 501, revision: 1 }]);
  const second = new AbortController();
  const blind = harness(withBoth(), () => ({ write: async input => blind.of("write").length === 1 ? inFlightCancel(second)(input) : Promise.reject(networkError()), read: async () => { throw networkError(); } }));
  expect((await run(blind.deps, second.signal)).result).toEqual({ status: "cancelled", cleanup: "unknown" });
  expect(blind.of("trash")).toEqual([]);
});

it("a lost account stops the copy at once and removes nothing", async () => {
  const upload = harness(withBoth(), scriptedUpload([httpError(401, "UNAUTHENTICATED", "会话已失效"), "ok"]));
  expect((await run(upload.deps)).result).toEqual({ status: "failed", step: "upload", code: "UNAUTHENTICATED", reason: "会话已失效", cleanup: "identity" });
  expect(kinds(upload)).toEqual(["create", "upload"]);
  const create = harness(withBoth(), () => ({ create: async () => { throw httpError(401, "IDENTITY_CHANGED", "账号状态已变化"); } }));
  expect((await run(create.deps)).result).toEqual({ status: "failed", step: "create", code: "IDENTITY_CHANGED", reason: "账号状态已变化", cleanup: "identity" });
  expect(kinds(create)).toEqual(["create"]);
});

it("refuses to start, and sends nothing, when there is no body in this browser or the target is not a cloud notebook", async () => {
  const absent = harness(undefined);
  expect((await run(absent.deps)).result).toEqual({ status: "failed", step: "prepare", code: "LOCAL_CONTENT_MISSING", reason: "此浏览器没有该笔记的本机内容", cleanup: "none" });
  const local = harness(withBoth(), () => ({ target: async () => "local" }));
  expect((await run(local.deps)).result).toEqual({ status: "failed", step: "prepare", code: "COPY_TARGET_UNAVAILABLE", reason: "目标笔记本已不是云端笔记本，无法复制", cleanup: "none" });
  const gone = harness(withBoth(), () => ({ target: async () => undefined }));
  expect((await run(gone.deps)).result).toMatchObject({ status: "failed", step: "prepare", code: "COPY_TARGET_UNAVAILABLE" });
  const unsaved = harness(withBoth(), () => ({ load: async () => { throw new Error("LOCAL_QUEUE_LOCKED"); } }));
  expect((await run(unsaved.deps)).result).toEqual({ status: "failed", step: "prepare", code: "LOCAL_QUEUE_LOCKED", reason: "编辑已暂停，未提交修改仍保留，可重新验证或导出。", cleanup: "none" });
  const broken = harness(sourceWith([], { type: "doc", content: [{ type: "paragraph", content: [{ type: "iframe" }] }] }));
  expect((await run(broken.deps)).result).toMatchObject({ status: "failed", step: "prepare", code: "UNSUPPORTED_CONTENT_SCHEMA", cleanup: "none" });
  for (const h of [absent, local, gone, unsaved, broken]) expect(kinds(h)).toEqual([]);
});

it("runs one copy at a time and stops a running copy before the account changes", async () => {
  let aborted = 0, confirmations = 0;
  let finish!: (value: CopyResult) => void;
  const task = { abort: () => { aborted++; }, finished: new Promise<CopyResult>(resolve => { finish = resolve; }) };
  const end = beginActiveCopy(task);
  expect(() => beginActiveCopy({ abort: () => {}, finished: Promise.resolve({ status: "cancelled", cleanup: "none" }) })).toThrow(expect.objectContaining({ code: "COPY_IN_PROGRESS" }));
  expect(await settleActiveCopy(() => { confirmations++; return false; })).toBe(false);
  expect(aborted).toBe(0);
  const settling = settleActiveCopy(() => { confirmations++; return true; });
  await Promise.resolve();
  expect(aborted).toBe(1);
  finish({ status: "cancelled", cleanup: "trashed" });
  expect(await settling).toBe(true);
  end();
  expect(await settleActiveCopy(() => true)).toBe(false);
  expect(confirmations).toBe(2);
});

// ---- Both languages carry every message the copy shows -------------------------

const copyMessages = [
  "复制到云端笔记本…", "此浏览器没有该笔记的本机正文，无法复制", "将笔记复制为云端笔记", "目标笔记本", "没有可用的云端笔记本",
  "正文 {0} 字符", "附件 {0} 个，共 {1}", "无附件",
  "复制后，正文和附件会上传并保存在服务器，不再只存于此浏览器，副本可以被全文搜索。原笔记不受影响。",
  "附件上传失败不会影响复制，副本中会在对应位置留下“附件未复制”的标记。",
  "我知悉正文和附件将上传到服务器", "历史版本、星标和置顶不会复制。", "上传并复制",
  "正在读取本机内容…", "正在创建副本…", "正在上传附件…", "正在写入正文…", "正在清理不完整副本…", "已上传 {0} / {1}", "{0} 个附件未能复制",
  "取消复制", "继续复制", "将停止复制，并删除已创建的不完整副本",
  "已复制到「{0}」", "已复制，{0} 个附件未能复制", "可在副本中重新上传这些文件", "打开副本", "完成", "关闭", "重试",
  "无法开始复制：{0}", "原因：{0}",
  "创建副本失败，服务器上没有留下笔记。",
  "创建副本失败，重试后仍无法确认结果。服务器上可能留下一篇标题以“复制未完成：”开头的笔记，请在目标笔记本中检查并删除。",
  "正文未能写入，不完整副本已移到最近删除。",
  "正文未能写入，且未能自动清理。请在目标笔记本中删除标题以“复制未完成：”开头的笔记。",
  "写入正文的结果无法确认，这篇笔记未被删除。它可能是完整副本，也可能标题以“复制未完成：”开头，请在目标笔记本中核对。",
  "副本已被其他标签页或设备修改，未覆盖也未删除。请在目标笔记本中核对。",
  "账号已切换或会话已失效，复制已停止，未清理副本。请切回原账号后，删除标题以“复制未完成：”开头的笔记。",
  "已取消复制，没有上传任何内容。", "已取消复制，不完整副本已移到最近删除。",
  "已取消复制，但未能确认清理结果。请在目标笔记本中删除标题以“复制未完成：”开头的笔记。",
  "已取消复制。副本已被其他标签页或设备修改，未删除。",
  "复制到云端正在进行。确定取消复制并删除不完整副本后继续？取消则返回。",
  "〔图片未复制：{0}〕", "〔图片未复制〕", "〔附件未复制：{0}〕", "〔附件未复制〕", "复制未完成：{0}",
  "目标笔记本已不是云端笔记本，无法复制", "请求超时", "网络连接失败", "已有一个复制正在进行，请等它结束", "取消", "未命名笔记", "已取消", "图片", "文件",
];
it("has an English message for every text the copy can show, placeholders included", () => {
  for (const message of copyMessages) {
    expect(english[message], message).toBeTruthy();
    for (const slot of message.match(/\{\d\}/g) ?? []) expect(english[message], message).toContain(slot);
  }
});

