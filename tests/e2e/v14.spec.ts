import { test, expect, type Page } from "./fixtures";
import { testEmail, testPassword } from "./credentials";
import type { NoteDetail, NoteListItem } from "../../shared/dto";

// plan_v14: copying a local note to a cloud notebook. Body first; attachments best effort.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
type Write = { method: string; path: string; body: string };
async function login(page: Page) {
  await page.goto("/"); await page.getByLabel("邮箱", { exact: true }).fill(testEmail()); await page.getByLabel("密码", { exact: true }).fill(testPassword()); await page.getByRole("button", { name: "登录", exact: true }).click(); await expect(page.locator(".workspace")).toBeVisible();
}
async function createLocalNote(page: Page, title: string, body: string) {
  const name = `V14 local ${Date.now()}`;
  await page.getByRole("button", { name: "新建文件夹", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "新建文件夹" });
  await dialog.getByLabel("文件夹名称").fill(name); await dialog.getByLabel("保存方式").selectOption("local"); await dialog.getByRole("checkbox").check(); await dialog.getByRole("button", { name: "创建", exact: true }).click(); await expect(dialog).toHaveCount(0);
  await page.getByRole("button", { name: `本机笔记本 ${name} (0)`, exact: true }).click(); await page.getByRole("button", { name: "新建笔记", exact: true }).click(); await expect(page.locator(".editor-meta .save-state")).toBeVisible();
  await page.getByLabel("笔记标题", { exact: true }).fill(title); await page.locator(".prose-editor").click(); await page.keyboard.type(body);
  await page.keyboard.press("ControlOrMeta+s"); await expect(page.locator(".editor-meta .save-state")).toHaveText("已保存到本机");
  return { noteId: Number(page.url().split("/").pop()), folderName: name };
}
async function createCloudFolder(page: Page, name: string) {
  await page.getByRole("button", { name: "新建文件夹", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "新建文件夹" });
  await dialog.getByLabel("文件夹名称").fill(name); await dialog.getByRole("button", { name: "创建", exact: true }).click(); await expect(dialog).toHaveCount(0);
}
async function addFile(page: Page, name: string, content: string) {
  await page.getByRole("button", { name: "更多格式与插入", exact: true }).click();
  await page.locator('input[type="file"][accept*="application/pdf"]').setInputFiles({ name, mimeType: "text/plain", buffer: Buffer.from(content) });
  await expect(page.locator(".prose-editor")).toContainText(name);
}
const noteOf = (page: Page, id: number) => page.evaluate(async id => (await fetch(`/api/notes/${id}`)).json() as Promise<NoteDetail>, id);
/** Opens the note's own menu and the copy dialog; returns the dialog with consent still withheld. */
const openCopyDialog = async (page: Page) => {
  await page.getByRole("button", { name: "笔记更多", exact: true }).click();
  await page.getByRole("button", { name: "复制到云端笔记本…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "将笔记复制为云端笔记" });
  await expect(dialog.getByRole("button", { name: "上传并复制", exact: true })).toBeDisabled();
  return dialog;
};

test("copies a local note with its image and file to a cloud notebook only after consent, leaving the original untouched", async ({ page }) => {
  await login(page);
  const writes: Write[] = [];
  page.on("request", request => { if (["POST", "PATCH"].includes(request.method())) writes.push({ method: request.method(), path: new URL(request.url()).pathname, body: request.postData() ?? "" }); });
  const { noteId: sourceId } = await createLocalNote(page, "V14 private title", "V14 PRIVATE BODY SENTENCE");
  await addFile(page, "v14-notes.txt", "V14 FILE BYTES");
  await page.getByRole("button", { name: "更多格式与插入", exact: true }).click();
  await page.locator('.file-tool[aria-label="上传图片"] input[type="file"]').setInputFiles({ name: "v14-photo.png", mimeType: "image/png", buffer: png });
  await expect(page.locator(".prose-editor img[data-attachment-id]").first()).toBeVisible();
  await page.keyboard.press("ControlOrMeta+s"); await expect(page.locator(".editor-meta .save-state")).toHaveText("已保存到本机");
  const targetName = `V14 target ${Date.now()}`;
  await createCloudFolder(page, targetName);
  writes.length = 0;

  const dialog = await openCopyDialog(page);
  // Before the checkbox nothing leaves this browser, and the dialog says what will.
  await expect(dialog).toContainText("附件 2 个");
  await expect(dialog).toContainText("原笔记不受影响");
  await expect(dialog.getByRole("checkbox")).not.toBeChecked();
  expect(writes.filter(write => write.body.includes("V14 PRIVATE BODY"))).toEqual([]);
  await dialog.getByLabel("目标笔记本").selectOption({ label: targetName });
  await dialog.getByRole("checkbox").check();
  await dialog.getByRole("button", { name: "上传并复制", exact: true }).click();
  await expect(dialog).toContainText(`已复制到「${targetName}」`);
  await dialog.getByRole("button", { name: "打开副本", exact: true }).click();

  const copyId = Number(page.url().split("/").pop());
  expect(copyId).not.toBe(sourceId);
  const copy = await noteOf(page, copyId);
  expect(copy.storage).toBe("remote"); expect(copy.folderId).not.toBe((await noteOf(page, sourceId)).folderId);
  const serialized = JSON.stringify(copy.content);
  expect(serialized).toContain("V14 private title"); expect(serialized).toContain("V14 PRIVATE BODY SENTENCE");
  expect(serialized).not.toContain("复制未完成"); expect(serialized).not.toContain("未复制"); expect(serialized).not.toContain("local-");
  const fileNode = (function find(node: unknown): { attrs: { attachmentId: string; fileName: string; size: number } } | undefined {
    const item = node as { type?: string; attrs?: { attachmentId: string; fileName: string; size: number }; content?: unknown[] };
    if (item?.type === "fileAttachment" || item?.type === "inlineFile") return item as never;
    return item?.content?.map(find).find(Boolean);
  })(copy.content)!;
  expect(fileNode.attrs).toMatchObject({ fileName: "v14-notes.txt", size: 14 });
  const image = (function find(node: unknown): { attrs: { attachmentId: string; src: string } } | undefined {
    const item = node as { type?: string; attrs: { attachmentId: string; src: string }; content?: unknown[] };
    if (item?.type === "image" || item?.type === "inlineImage") return item as never;
    return item?.content?.map(find).find(Boolean);
  })(copy.content)!;
  expect(image.attrs.src).toBe(`/api/attachments/${image.attrs.attachmentId}`);
  const downloaded = await page.evaluate(async ({ file, image }) => {
    const text = await (await fetch(`/api/attachments/${file}`)).text(), photo = await (await fetch(`/api/attachments/${image}`)).arrayBuffer();
    return { status: text, bytes: new Uint8Array(photo).length };
  }, { file: fileNode.attrs.attachmentId, image: image.attrs.attachmentId });
  expect(downloaded).toEqual({ status: "V14 FILE BYTES", bytes: png.length });

  // One placeholder note, one upload per attachment, one write of the final body: no duplicate can exist.
  const creates = writes.filter(write => write.path === "/api/notes");
  expect(creates).toHaveLength(1); expect(creates[0]!.body).toContain("复制未完成：V14 private title"); expect(creates[0]!.body).not.toContain("V14 PRIVATE BODY");
  expect(writes.filter(write => write.path === "/api/attachments")).toHaveLength(2);
  const patches = writes.filter(write => write.method === "PATCH");
  expect(patches.map(write => write.path)).toEqual([`/api/notes/${copyId}`]); expect(patches[0]!.body).toContain("V14 PRIVATE BODY SENTENCE");

  // The original keeps its body in this browser and still has none on the server.
  const original = await noteOf(page, sourceId);
  expect(original.storage).toBe("local"); expect(JSON.stringify(original.content)).not.toContain("V14 PRIVATE"); expect(JSON.stringify(original.content)).not.toContain("v14-notes");
  await page.goto(`/notes/${sourceId}`); await expect(page.locator(".prose-editor")).toContainText("V14 PRIVATE BODY SENTENCE"); await expect(page.locator(".prose-editor")).toContainText("v14-notes.txt");
});

test("an attachment that cannot be uploaded is marked in the copy and does not stop the rest", async ({ page }) => {
  await login(page);
  let refused = 0;
  await page.route("**/api/attachments", async route => {
    if (route.request().postDataBuffer()?.includes(Buffer.from('filename="v14-broken.txt"'))) { refused++; await route.abort("connectionfailed"); }
    else await route.continue();
  });
  const { noteId: sourceId } = await createLocalNote(page, "V14 partial", "V14 BODY WITH ONE FAILED ATTACHMENT");
  await addFile(page, "v14-good.txt", "GOOD BYTES"); await addFile(page, "v14-broken.txt", "BROKEN BYTES");
  const targetName = `V14 partial target ${Date.now()}`;
  await createCloudFolder(page, targetName);
  const dialog = await openCopyDialog(page);
  await dialog.getByLabel("目标笔记本").selectOption({ label: targetName });
  await dialog.getByRole("checkbox").check(); await dialog.getByRole("button", { name: "上传并复制", exact: true }).click();
  await expect(dialog).toContainText("已复制，1 个附件未能复制");
  await expect(dialog).toContainText("v14-broken.txt"); await expect(dialog).toContainText("可在副本中重新上传这些文件");
  await dialog.getByRole("button", { name: "打开副本", exact: true }).click();
  const copy = await noteOf(page, Number(page.url().split("/").pop()));
  const serialized = JSON.stringify(copy.content);
  expect(serialized).toContain("〔附件未复制：v14-broken.txt〕"); expect(serialized).toContain("v14-good.txt"); expect(serialized).toContain("V14 BODY WITH ONE FAILED ATTACHMENT");
  expect(serialized).not.toContain("local-"); expect(copy.storage).toBe("remote");
  // Retried under the same id, then given up: nothing of the failed file reached the server.
  expect(refused).toBe(3);
  expect((await (await page.request.get("/api/notes/" + copy.id + "/stats")).json()).attachments.count).toBe(1);
  expect((await noteOf(page, sourceId)).storage).toBe("local");
});

test("cancelling during an upload moves the incomplete copy to trash", async ({ page }) => {
  await login(page);
  const held: Array<import("@playwright/test").Route> = [];
  await page.route("**/api/attachments", route => { held.push(route); });
  const { noteId: sourceId } = await createLocalNote(page, "V14 cancel", "V14 CANCELLED BODY");
  await addFile(page, "v14-hold.txt", "HELD BYTES");
  const targetName = `V14 cancel target ${Date.now()}`;
  await createCloudFolder(page, targetName);
  const dialog = await openCopyDialog(page);
  await dialog.getByLabel("目标笔记本").selectOption({ label: targetName });
  await dialog.getByRole("checkbox").check(); await dialog.getByRole("button", { name: "上传并复制", exact: true }).click();
  await expect(dialog).toContainText("正在上传附件");
  await dialog.getByRole("button", { name: "取消复制", exact: true }).click();
  await expect(dialog).toContainText("将停止复制，并删除已创建的不完整副本");
  await dialog.getByRole("button", { name: "取消复制", exact: true }).click();
  await expect(dialog).toContainText("已取消复制，不完整副本已移到最近删除");
  for (const route of held) await route.abort().catch(() => {});

  const trash = await page.evaluate(async () => ((await (await fetch("/api/notes?deleted=1&pageSize=50&page=1&sort_by=updated_at&sort_dir=desc")).json()) as { items: NoteListItem[] }).items);
  const abandoned = trash.find(item => item.title.startsWith("复制未完成：V14 cancel"));
  expect(abandoned).toBeDefined();
  const leftover = await noteOf(page, abandoned!.id);
  expect(leftover.deletedAt).not.toBeNull(); expect(JSON.stringify(leftover.content)).toContain("复制未完成：V14 cancel"); expect(JSON.stringify(leftover.content)).not.toContain("V14 CANCELLED BODY");
  expect((await (await page.request.get("/api/notes/" + abandoned!.id + "/stats")).json()).attachments.count).toBe(0);
  expect((await noteOf(page, sourceId)).storage).toBe("local");
  // The dialog stays open with the outcome and nothing is selected behind it.
  await expect(dialog.getByRole("button", { name: "关闭", exact: true })).toBeVisible();
});

test("a browser without the local body cannot start a copy and is told why", async ({ page, browser }) => {
  await login(page);
  const { noteId: sourceId } = await createLocalNote(page, "V14 elsewhere", "V14 BODY ONLY IN THE FIRST BROWSER");
  const other = await browser.newContext(), device = await other.newPage();
  try {
    await login(device); await device.goto(`/notes/${sourceId}`);
    await device.getByRole("button", { name: "笔记更多", exact: true }).click();
    const item = device.getByRole("button", { name: /复制到云端笔记本…/ });
    await expect(item).toBeDisabled();
    await expect(item).toContainText("此浏览器没有该笔记的本机正文，无法复制");
  } finally { await other.close(); }
});

test("the whole copy works in English on a 390px wide screen", async ({ page }) => {
  await login(page);
  const { folderName } = await createLocalNote(page, "V14 english title", "V14 ENGLISH BODY");
  const targetName = `V14 english target ${Date.now()}`;
  await createCloudFolder(page, targetName);
  // The copy itself is what runs in English at phone width; the fixture above is built in the default language.
  // A phone home opens on the first notebook, so the local notebook is picked in the selector first.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => localStorage.setItem("uranus.locale", "en"));
  await page.goto("/");
  await page.getByRole("combobox", { name: "Select notebook" }).selectOption({ label: `${folderName} (1)` });
  await page.getByRole("button", { name: "Manage note: V14 english title", exact: true }).click();
  await page.getByRole("button", { name: "Copy to a cloud notebook…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Copy the note as a cloud note" });
  await expect(dialog).toContainText("No attachments");
  await dialog.getByLabel("Target notebook").selectOption({ label: targetName });
  await dialog.getByRole("checkbox").check();
  await dialog.getByRole("button", { name: "Upload and copy", exact: true }).click();
  await expect(dialog).toContainText(`Copied to “${targetName}”`);
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull(); expect(box!.x).toBeGreaterThanOrEqual(0); expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  await dialog.getByRole("button", { name: "Open the copy", exact: true }).click();
  await expect(page.locator(".prose-editor")).toContainText("V14 ENGLISH BODY");
  expect((await noteOf(page, Number(page.url().split("/").pop()))).storage).toBe("remote");
});
