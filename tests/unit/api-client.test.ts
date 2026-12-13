import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { activateIdentity } from "../../src/state/identity";
beforeEach(() => activateIdentity("test-user"));
import { createFolder, createNoteWithContent, listNotes, patchNote, removeNote, setCsrfToken, uploadAttachment } from "../../src/api/client";

afterEach(() => { vi.unstubAllGlobals(); setCsrfToken(""); });

it("loads the notes list with a query signal when AbortSignal.any is unavailable", async () => {
  vi.stubGlobal("AbortSignal", {});
  const fetchMock = vi.fn(async (_path: string, init: RequestInit) => {
    expect(init.signal?.aborted).toBe(false);
    return Response.json({ items: [] });
  });
  vi.stubGlobal("fetch", fetchMock);
  await expect(listNotes({ folderId: 42 }, 1, new AbortController().signal)).resolves.toEqual({ items: [] });
  expect(fetchMock.mock.calls[0]?.[0]).toContain("folder_id=42");
});

it.each(["caller", "account"] as const)("cancels a notes request when the %s cancels", async source => {
  const caller = new AbortController();
  vi.stubGlobal("fetch", vi.fn((_path: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    const signal = init.signal!;
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  })));
  const rejected = expect(listNotes({}, 1, caller.signal)).rejects.toMatchObject({ name: "AbortError" });
  if (source === "caller") caller.abort();
  else activateIdentity("other-user");
  await rejected;
});

it("lets fetch set multipart headers while retaining CSRF and cookies", async () => {
  const fetchMock = vi.fn(async (_path: unknown, init?: RequestInit) => {
    if(_path==="/api/notes/1")return Response.json({id:1,storage:"remote"});
    expect(new Headers(init?.headers).has("Content-Type")).toBe(false);
    expect(new Headers(init?.headers).get("X-CSRF-Token")).toBe("test-csrf");
    expect(init?.credentials).toBe("same-origin");
    expect(init?.body).toBeInstanceOf(FormData);
    expect((init?.body as FormData).get("note_id")).toBe("1");
    return Response.json({ id: "test-attachment" });
  });
  vi.stubGlobal("fetch", fetchMock); setCsrfToken("test-csrf");
  await uploadAttachment(1, new File(["test"], "test.png", { type: "image/png" }));
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("still sends JSON requests with the JSON content type", async () => {
  vi.stubGlobal("fetch", vi.fn(async (_path: unknown, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("Content-Type")).toBe("application/json");
    expect(JSON.parse(String(init?.body))).toEqual({ name: "test" });
    return Response.json({ id: 1 });
  }));
  await createFolder("test");
});

it("rejects a late response even when an underlying transport ignores abort", async () => {
  let release!: (response: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(resolve => { release = resolve; })));
  const pending = createFolder("old-user-folder");
  const rejected = expect(pending).rejects.toMatchObject({ code: "IDENTITY_CHANGED" });
  activateIdentity("new-user");
  release(Response.json({ id: 7, name: "old-user-folder" }));
  await rejected;
});

// plan_v14: a copy to the cloud fixes its operation ids and can be cancelled at any request.
it("sends the operation id a copy fixed for create, upload, write and trash", async () => {
  const bodies: Array<[string, string, unknown]> = [];
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
    bodies.push([init?.method ?? "GET", path, init?.body === undefined ? undefined : init.body instanceof FormData ? { note_id: init.body.get("note_id"), operation_id: init.body.get("operation_id") } : JSON.parse(String(init.body))]);
    if (path === "/api/folders") return Response.json([]);
    if (init?.body instanceof FormData) return Response.json({ id: "new-attachment" });
    return Response.json({ id: 9, storage: "remote", revision: 1 });
  });
  vi.stubGlobal("fetch", fetchMock);
  const caller = new AbortController();
  await createNoteWithContent(5, { type: "doc", content: [{ type: "paragraph" }] }, "11111111-1111-7111-8111-111111111111", caller.signal);
  await uploadAttachment(9, new File(["test"], "test.png", { type: "image/png" }), { operationId: "22222222-2222-7222-8222-222222222222", signal: caller.signal });
  await patchNote(9, 1, { content: { type: "doc", content: [{ type: "paragraph" }] } }, false, "33333333-3333-7333-8333-333333333333", caller.signal);
  await removeNote(9, 2, caller.signal);
  expect(bodies.map(([method, path]) => `${method} ${path}`)).toEqual(["GET /api/folders", "POST /api/notes", "POST /api/attachments", "PATCH /api/notes/9", "DELETE /api/notes/9"]);
  expect(bodies.slice(1).map(([, , body]) => (body as { operation_id: string }).operation_id)).toEqual(["11111111-1111-7111-8111-111111111111", "22222222-2222-7222-8222-222222222222", "33333333-3333-7333-8333-333333333333", expect.stringMatching(/^[0-9a-f-]{36}$/)]);
  expect(bodies[2]?.[2]).toMatchObject({ note_id: "9" });
  expect((bodies[3]?.[2] as { expected_revision: number }).expected_revision).toBe(1);
});

it("stops an upload when the copy that started it is cancelled", async () => {
  const fetchMock = vi.fn((path: string, init?: RequestInit) => {
    // A fresh id: an earlier test already taught the client the storage of note 9.
    if (path === "/api/notes/17") return Promise.resolve(Response.json({ id: 17, storage: "remote" }));
    return new Promise<Response>((_resolve, reject) => {
      const signal = init!.signal!;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  const caller = new AbortController();
  const rejected = expect(uploadAttachment(17, new File(["test"], "test.png", { type: "image/png" }), { signal: caller.signal })).rejects.toMatchObject({ name: "AbortError" });
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  caller.abort();
  await rejected;
});
