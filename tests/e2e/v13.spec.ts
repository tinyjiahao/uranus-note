import { writeFile } from "node:fs/promises";
import { test, expect } from "./fixtures";
import { testEmail, testPassword } from "./credentials";
async function login(page:import("@playwright/test").Page) {
  await page.goto("/");await page.getByLabel("邮箱",{exact:true}).fill(testEmail());await page.getByLabel("密码",{exact:true}).fill(testPassword());await page.getByRole("button",{name:"登录",exact:true}).click();await expect(page.locator(".workspace")).toBeVisible();
}
async function createLocalFolder(page:import("@playwright/test").Page,name:string) {
  await page.getByRole("button",{name:"新建文件夹",exact:true}).click();const dialog=page.getByRole("dialog",{name:"新建文件夹"});
  await expect(dialog.getByLabel("保存方式")).toBeVisible();
  await dialog.getByLabel("文件夹名称").fill(name);await dialog.getByLabel("保存方式").selectOption("local");await dialog.getByRole("checkbox").check();await dialog.getByRole("button",{name:"创建",exact:true}).click();await expect(dialog).toHaveCount(0);
  await page.getByRole("button",{name:`本机笔记本 ${name} (0)`,exact:true}).click();await page.getByRole("button",{name:"新建笔记",exact:true}).click();await expect(page.locator(".editor-meta .save-state")).toBeVisible();
}
test("local title/body, attachment, history and snapshot roundtrip stay in this browser",async({page,context},testInfo)=>{
  await login(page);const writes:Array<{url:string;body:string}>=[];page.on("request",request=>{if(["POST","PATCH"].includes(request.method()))writes.push({url:request.url(),body:request.postData() ?? ""});});
  await createLocalFolder(page,`V13 local ${Date.now()}`);
  const id=Number(page.url().split("/").pop());
  await page.getByLabel("笔记标题",{exact:true}).fill("");await page.locator(".prose-editor").click();await page.keyboard.type("PRIVATE BODY NEVER UPLOAD");
  await expect(page.locator(".editor-meta .save-state")).toContainText("已保存到本机");await page.keyboard.press("ControlOrMeta+s");
  await expect(page.locator(".editor-meta .save-state")).toHaveText("已保存到本机");expect(writes.some(item=>item.body.includes("PRIVATE BODY NEVER UPLOAD"))).toBe(false);
  const server=await page.evaluate(async id=>(await fetch(`/api/notes/${id}`)).json() as Promise<import("../../shared/dto").NoteDetail>,id);expect(server.title).toBe("");expect(server.snippet).toBe("");expect(JSON.stringify(server.content)).not.toContain("PRIVATE");
  await page.reload();await expect(page.locator(".prose-editor")).toContainText("PRIVATE BODY NEVER UPLOAD");
  if(await page.getByRole("button",{name:"接管编辑",exact:true}).isVisible()){page.once("dialog",dialog=>dialog.accept());await page.getByRole("button",{name:"接管编辑",exact:true}).click();}
  await page.getByRole("button",{name:"更多格式与插入",exact:true}).click();await page.locator('input[type="file"][accept*="application/pdf"]').setInputFiles({name:"private.txt",mimeType:"text/plain",buffer:Buffer.from("LOCAL FILE SECRET")});
  await expect(page.locator(".prose-editor")).toContainText("private.txt");await page.keyboard.press("ControlOrMeta+s");await expect(page.locator(".editor-meta .save-state")).toContainText("已保存到本机");
  expect(writes.some(item=>new URL(item.url).pathname==="/api/attachments")).toBe(false);
  await page.getByRole("button",{name:"版本历史",exact:true}).click();await page.getByRole("button",{name:"标记版本",exact:true}).click();await expect(page.locator(".version-panel")).toContainText("未命名笔记");await page.locator(".version-panel").getByRole("button",{name:"关闭",exact:true}).click();
  const second=await context.newPage();await second.goto(`/notes/${id}`);await expect(second.locator(".draft-banner")).toContainText(/LOCAL_NOTE_BUSY|另一个标签页/);await second.close();
  await page.screenshot({path:testInfo.outputPath("local-editor.png")});
  // Exercise the same archive engine used by the panel, with a download sink
  // in memory in this isolated browser rather than triggering many OS dialogs.
  const result=await page.evaluate(async id=>{
    const load=(path:string)=>import(performance.getEntriesByType("resource").map(item=>item.name).findLast(name=>new URL(name).pathname===path) ?? path);const runtime=await load("/src/local/runtime.ts") as typeof import("../../src/local/runtime");const archive=await load("/src/local/archive.ts") as typeof import("../../src/local/archive");const restore=await load("/src/local/restore.ts") as typeof import("../../src/local/restore");const api=await load("/src/api/client.ts") as typeof import("../../src/api/client");
    await runtime.releaseLocalControllers();const lock=await runtime.localDatabase.lockSnapshot("test");const files:File[]=[];
    try{for await(const item of archive.exportLocalArchive(runtime.localDatabase,lock,id))files.push(new File([item.blob],item.name));}finally{await runtime.localDatabase.unlockSnapshot(lock);}
    const root=files.find(file=>file.name.endsWith("-complete.json"))!,meta=await api.getNoteMetadata(id),batch=api.uuidv7();
    await archive.stageLocalArchive(runtime.localDatabase,root,files,meta.folderId,batch);
    let created=0;await restore.resumeLocalRestore(runtime.localDatabase,batch,async payload=>{created++;return api.createLocalNoteMetadata(payload);},api.uuidv7,"restore-test");
    await restore.resumeLocalRestore(runtime.localDatabase,batch,async payload=>{created++;return api.createLocalNoteMetadata(payload);},api.uuidv7,"restore-test");
    let copy;for await(const doc of runtime.localDatabase.scan<import("../../src/local/database").LocalDocument>("documents"))if(doc.noteId!==id)copy=doc;
    return {created,content:copy?.content,history:copy? (await runtime.localDatabase.history(copy.noteId)).length:0};
  },id);
  expect(result.created).toBe(1);expect(JSON.stringify(result.content)).toContain("PRIVATE BODY NEVER UPLOAD");expect(result.history).toBeGreaterThan(0);
});
test("a second browser sees metadata without fabricating local body",async({page,browser})=>{
  await login(page);await createLocalFolder(page,`V13 missing ${Date.now()}`);await page.getByLabel("笔记标题",{exact:true}).fill("local-only-title");await page.keyboard.press("ControlOrMeta+s");await expect(page.locator(".editor-meta .save-state")).toHaveText("已保存到本机");
  const url=page.url(),other=await browser.newContext(),device=await other.newPage();await login(device);await device.goto(url);await expect(device.getByText("此浏览器没有该笔记的本机内容。内容可能保存在其他浏览器或设备，也可能已被清除。",{exact:true})).toBeVisible();await expect(device.getByLabel("笔记标题",{exact:true})).toHaveCount(0);
  await device.getByRole("button",{name:"星标",exact:true}).click();await expect.poll(async()=>device.evaluate(async()=>{const id=location.pathname.split("/").pop();return ((await (await fetch(`/api/notes/${id}`)).json()) as {starred:boolean}).starred;})).toBe(true);await other.close();
});

test("large local archive roundtrips 110MB of attachments and 50 near-limit histories",async({page,context},testInfo)=>{
  test.setTimeout(300000);await login(page);await createLocalFolder(page,`V13 archive ${Date.now()}`);
  const sourceId=Number(page.url().split("/").pop());
  const setupStarted=Date.now();
  await page.evaluate(async id=>{
    const load=(path:string)=>import(performance.getEntriesByType("resource").map(item=>item.name).findLast(name=>new URL(name).pathname===path) ?? path);
    const runtime=await load("/src/local/runtime.ts") as typeof import("../../src/local/runtime");await runtime.releaseLocalControllers();
    const db=runtime.localDatabase;let lease=await db.lease(id,"resource-test"),revision=(await db.read(id))!.localRevision;
    const content:import("../../shared/dto").ContentNode={type:"doc",content:[{type:"paragraph",content:[{type:"text",text:"Archive resource fixture"}]},{type:"paragraph",content:[{type:"text",text:"x".repeat(1430000)}]},{type:"paragraph",content:[]}]};
    for(let index=0;index<11;index++){
      lease=await db.renew(lease);const file=await db.addAttachment(new Blob([new Uint8Array(10000000).fill(65+index)],{type:"text/plain"}),`part-${index}.txt`,lease);
      content.content![2]!.content!.push({type:"inlineFile",attrs:{attachmentId:file.id,fileName:file.fileName,mime:file.mime,size:file.size}});
    }
    for(let index=1;index<=51;index++){
      lease=await db.renew(lease);content.content![0]!.content![0]!.text=`Archive resource fixture ${index}`;
      const saved=await db.save(lease,revision,index,content);revision=saved.localRevision;await db.snapshot(lease,crypto.randomUUID(),true);
    }
    await db.release(lease);
  },sourceId);
  const setupMs=Date.now()-setupStarted,session=await context.newCDPSession(page),samples:Array<{phase:string;usedHeapSize:number;backingStorageSize:number}>=[];
  let phase="export",sampling=false;
  await page.exposeFunction("v13ResourcePhase",(value:string)=>{phase=value;});
  const sample=async()=>{if(sampling)return;sampling=true;try{const data=await session.send("Runtime.getHeapUsage");samples.push({phase,usedHeapSize:data.usedSize,backingStorageSize:data.backingStorageSize ?? 0});}finally{sampling=false;}};
  const sampler=setInterval(()=>void sample().catch(()=>{}),50),started=Date.now();
  try {
    await page.evaluate(async id=>{
      const load=(path:string)=>import(performance.getEntriesByType("resource").map(item=>item.name).findLast(name=>new URL(name).pathname===path) ?? path);
      const runtime=await load("/src/local/runtime.ts") as typeof import("../../src/local/runtime"),archive=await load("/src/local/archive.ts") as typeof import("../../src/local/archive");
      const lock=await runtime.localDatabase.lockSnapshot("resource-export"),iterator=archive.exportLocalArchive(runtime.localDatabase,lock,id);
      (window as unknown as {v13ArchiveNext:()=>Promise<boolean>}).v13ArchiveNext=async()=>{
        const result=await iterator.next();if(result.done){await runtime.localDatabase.unlockSnapshot(lock);return false;}
        const url=URL.createObjectURL(result.value.blob),a=document.createElement("a");a.href=url;a.download=result.value.name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);return true;
      };
    },sourceId);
    const files:string[]=[];
    for(;;){const download=page.waitForEvent("download",{timeout:30000});const more=await page.evaluate(()=>(window as unknown as {v13ArchiveNext:()=>Promise<boolean>}).v13ArchiveNext());if(!more){void download.catch(()=>{});break;}const item=await download,path=testInfo.outputPath(item.suggestedFilename());await item.saveAs(path);files.push(path);}
    const exportMs=Date.now()-started;expect(files.filter(path=>path.endsWith(".zip")).length).toBeGreaterThanOrEqual(4);
    phase="restore";const restoreStarted=Date.now();await page.evaluate(()=>{const input=document.createElement("input");input.type="file";input.multiple=true;input.id="archive-resource-files";document.body.appendChild(input);});
    await page.locator("#archive-resource-files").setInputFiles(files);
    const result=await page.evaluate(async id=>{
      const load=(path:string)=>import(performance.getEntriesByType("resource").map(item=>item.name).findLast(name=>new URL(name).pathname===path) ?? path);
      const runtime=await load("/src/local/runtime.ts") as typeof import("../../src/local/runtime"),archive=await load("/src/local/archive.ts") as typeof import("../../src/local/archive"),restore=await load("/src/local/restore.ts") as typeof import("../../src/local/restore"),api=await load("/src/api/client.ts") as typeof import("../../src/api/client");
      const files=Array.from((document.querySelector("#archive-resource-files") as HTMLInputElement).files!),root=files.find(file=>file.name.endsWith("-complete.json"))!,meta=await api.getNoteMetadata(id),batch=api.uuidv7();
      await archive.stageLocalArchive(runtime.localDatabase,root,files,meta.folderId,batch);let newId=0,calls=0;
      const create=async(payload:Parameters<typeof api.createLocalNoteMetadata>[0])=>{calls++;const result=await api.createLocalNoteMetadata(payload);newId=result.id;return result;};
      await restore.resumeLocalRestore(runtime.localDatabase,batch,create,api.uuidv7,"resource-restore");await restore.resumeLocalRestore(runtime.localDatabase,batch,create,api.uuidv7,"resource-restore");
      const doc=(await runtime.localDatabase.read(newId))!,history=await runtime.localDatabase.history(newId);let bytes=0,attachments=0;await (window as unknown as {v13ResourcePhase:(phase:string)=>Promise<void>}).v13ResourcePhase("verification");
      for await(const item of runtime.localDatabase.scan<import("../../src/local/database").LocalAttachment>("attachments"))if(item.noteId===newId){attachments++;bytes+=item.size;const value=new Uint8Array(await item.blob.arrayBuffer());if(value[0]!==65+Number(item.fileName.match(/\d+/)![0]))throw new Error("Attachment bytes changed");}
      return {calls,attachments,bytes,history:history.length,bodyBytes:new TextEncoder().encode(JSON.stringify(doc.content)).length};
    },sourceId);
    expect(result).toMatchObject({calls:1,attachments:11,bytes:110000000,history:50});expect(result.bodyBytes).toBeGreaterThan(1400000);
    await sample();const report={setupMs,exportMs,restoreMs:Date.now()-restoreStarted,result,samples};const path=testInfo.outputPath("archive-resources.json");await writeFile(path,JSON.stringify(report,null,2));await testInfo.attach("archive-resources.json",{contentType:"application/json",path});
  } finally {clearInterval(sampler);await session.detach();}
});

test("local data panel downloads every archive part and resumes editing",async({page},testInfo)=>{
  await login(page);await createLocalFolder(page,`V13 panel ${Date.now()}`);await page.locator(".prose-editor").click();await page.keyboard.type("panel private content");await expect(page.locator(".editor-meta .save-state")).toContainText("已保存到本机");
  await page.getByRole("button",{name:"笔记更多",exact:true}).click();await page.getByRole("button",{name:"本机数据",exact:true}).click();const panel=page.getByRole("dialog",{name:"本机数据",exact:true});await expect(panel).toBeVisible();await panel.getByRole("button",{name:"导出全部本机数据",exact:true}).click();
  const names:string[]=[];
  for(let index=0;index<10;index++){
    const link=panel.getByRole("link",{name:"下载此文件",exact:true});await expect(link).toBeVisible();const download=page.waitForEvent("download");await link.click();const file=await download;names.push(file.suggestedFilename());await file.saveAs(testInfo.outputPath(file.suggestedFilename()));
    if(names.at(-1)!.endsWith("-complete.json")){await panel.getByRole("button",{name:"结束",exact:true}).click();break;}
    await panel.getByRole("button",{name:"已下载，生成下一文件",exact:true}).click();
  }
  expect(names.some(name=>name.endsWith(".zip"))).toBe(true);expect(names.at(-1)).toMatch(/-complete\.json$/);await expect(panel).toContainText("归档文件已生成");await panel.getByRole("button",{name:"关闭",exact:true}).click();await expect(panel).toHaveCount(0);await expect(page.locator(".prose-editor")).toContainText("panel private content");await expect(page.locator('.prose-editor[contenteditable="true"]')).toBeVisible();
});
test("switching between visited local notes shows and edits only the selected note",async({page})=>{
  await login(page);await createLocalFolder(page,`V13 switch ${Date.now()}`);
  const first=Number(page.url().split("/").pop());
  await page.getByLabel("笔记标题",{exact:true}).fill("switch-first");await page.locator(".prose-editor").click();await page.keyboard.type("FIRST BODY");
  await expect(page.locator(".editor-meta .save-state")).toContainText("已保存到本机");await page.keyboard.press("ControlOrMeta+s");await expect(page.locator(".editor-meta .save-state")).toHaveText("已保存到本机");
  await page.getByRole("button",{name:"新建笔记",exact:true}).click();await expect(page).not.toHaveURL(new RegExp(`/notes/${first}$`));
  await expect(page.locator(".editor-meta .save-state")).toBeVisible();await expect(page.locator(".prose-editor")).not.toContainText("FIRST BODY");
  const second=Number(page.url().split("/").pop());
  await page.getByLabel("笔记标题",{exact:true}).fill("switch-second");await page.locator(".prose-editor").click();await page.keyboard.type("SECOND BODY");
  await expect(page.locator(".editor-meta .save-state")).toContainText("已保存到本机");await page.keyboard.press("ControlOrMeta+s");await expect(page.locator(".editor-meta .save-state")).toHaveText("已保存到本机");
  const open=async(id:number,title:string,body:string,other:string)=>{
    await page.locator(`[data-note-id="${id}"] .note-row`).click();await expect(page).toHaveURL(new RegExp(`/notes/${id}$`));
    await expect(page.getByLabel("笔记标题",{exact:true})).toHaveValue(title);await expect(page.locator(".prose-editor")).toContainText(body);await expect(page.locator(".prose-editor")).not.toContainText(other);
  };
  // Both notes have been opened, so switching no longer remounts the workspace.
  await open(first,"switch-first","FIRST BODY","SECOND BODY");await open(second,"switch-second","SECOND BODY","FIRST BODY");
  await open(first,"switch-first","FIRST BODY","SECOND BODY");await page.locator(".prose-editor").click();await page.keyboard.type("TYPED IN FIRST");await expect(page.locator(".editor-meta .save-state")).toContainText("已保存到本机");
  await open(second,"switch-second","SECOND BODY","TYPED IN FIRST");await open(first,"switch-first","TYPED IN FIRST","SECOND BODY");
});
test("local notebooks show one laptop icon and keep a spoken name",async({page},testInfo)=>{
  await login(page);const name=`V13 icon ${Date.now()}`;await createLocalFolder(page,name);
  const local=page.getByRole("button",{name:`本机笔记本 ${name} (1)`,exact:true});
  await expect(local).toBeVisible();await expect(local).not.toContainText("▣");await expect(local.locator("svg")).toHaveCount(1);await expect(local.locator("svg.lucide-laptop")).toHaveCount(1);
  // Remote notebooks keep the plain folder icon.
  await expect(page.locator(".folder-row .scope-button svg.lucide-folder").first()).toBeAttached();
  await page.locator(".sidebar nav").evaluate(nav=>{nav.scrollTop=0;});await page.locator(".sidebar").screenshot({path:testInfo.outputPath("sidebar.png")});
});
test("local save status sits in the title bar and offers retry only after a failed sync",async({page},testInfo)=>{
  await login(page);await createLocalFolder(page,`V13 status ${Date.now()}`);
  const status=page.locator(".editor-meta .save-state"),retry=page.getByRole("button",{name:"重试",exact:true});
  await expect(status).toHaveText("已保存到本机");await expect(page.locator(".local-save-status")).toHaveCount(0);await expect(retry).toHaveCount(0);
  // The local-only notice is an icon with the same name as the sidebar's local notebook icon.
  const localOnly=page.getByRole("img",{name:"正文仅存此浏览器",exact:true});await expect(localOnly).toBeVisible();await expect(localOnly.locator("svg.lucide-laptop")).toHaveCount(1);await expect(page.locator(".editor-meta")).not.toContainText("正文仅存此浏览器");
  // The title bar yields the folder select and truncates the meta line before the title.
  const folderSelect=page.locator(".editor-meta > .folder-select");await expect(folderSelect).toBeVisible();
  for(const width of [1280,390]){await page.setViewportSize({width,height:720});const title=await page.locator(".note-title-host").boundingBox();expect(title?.width,`title width at ${width}px`).toBeGreaterThan(60);}
  await expect(folderSelect).toBeHidden();await expect(status).toBeVisible();await page.setViewportSize({width:1280,height:720});
  const patched=(url:URL)=>url.pathname.startsWith("/api/notes/");
  const failSync=(route:import("@playwright/test").Route)=>route.request().method()==="PATCH"?route.fulfill({status:403,contentType:"application/json",body:JSON.stringify({error:{code:"FORBIDDEN",message:"sync blocked by test"}})}):route.continue();
  await page.route(patched,failSync);
  await page.getByLabel("笔记标题",{exact:true}).fill("blocked title");await page.keyboard.press("ControlOrMeta+s");
  await expect(status).toHaveText("已保存到本机 · 同步失败");await expect(retry).toBeVisible();
  await page.screenshot({path:testInfo.outputPath("local-header.png")});
  await page.unroute(patched,failSync);await retry.click();
  await expect(status).toHaveText("已保存到本机");await expect(retry).toHaveCount(0);
  await expect.poll(()=>page.evaluate(async()=>{const id=location.pathname.split("/").pop();return ((await (await fetch(`/api/notes/${id}`)).json()) as {title:string}).title;})).toBe("blocked title");
});
test("local rows show this browser's own summary and never send it to the server",async({page,browser})=>{
  const writes:string[]=[],lists:string[]=[];
  page.on("request",request=>{if(["POST","PATCH"].includes(request.method()))writes.push(request.postData() ?? "");});
  page.on("response",response=>{if(new URL(response.url()).pathname==="/api/notes" && response.request().method()==="GET")void response.text().then(body=>lists.push(body));});
  await login(page);const name=`V13 summary ${Date.now()}`;await createLocalFolder(page,name);
  const id=Number(page.url().split("/").pop()),row=page.locator(`[data-note-id="${id}"]`);
  await page.getByLabel("笔记标题",{exact:true}).fill("summary-title");await page.locator(".prose-editor").click();await page.keyboard.type("SUMMARY FIRST LINE");await page.keyboard.press("Enter");await page.keyboard.type("SECOND LINE");
  await expect(page.locator(".editor-meta .save-state")).toContainText("已保存到本机");await page.keyboard.press("ControlOrMeta+s");await expect(page.locator(".editor-meta .save-state")).toHaveText("已保存到本机");
  await expect(row).toContainText("SUMMARY FIRST LINE");await expect(row).not.toContainText("正文保存在此浏览器");await expect(row).not.toContainText("SECOND LINE");
  await expect(row.locator(".note-row-title svg.lucide-laptop")).toHaveCount(1);
  // The row follows later body edits made in this browser.
  await page.locator(".prose-editor p").first().click({position:{x:1,y:8}});await page.keyboard.type("EDITED ");
  await expect(row).toContainText("EDITED SUMMARY FIRST LINE");
  // The summary exists only in this browser: it is never written or listed by the server.
  await expect.poll(()=>lists.some(body=>body.includes("summary-title"))).toBe(true);
  expect(writes.join("\n")).not.toContain("SUMMARY FIRST LINE");expect(lists.join("\n")).not.toContain("SUMMARY FIRST LINE");expect(lists.join("\n")).not.toContain("SECOND LINE");
  const other=await browser.newContext(),device=await other.newPage();await login(device);await device.getByRole("button",{name:`本机笔记本 ${name} (1)`,exact:true}).click();
  const foreign=device.locator(`[data-note-id="${id}"]`);await expect(foreign).toContainText("此浏览器没有本机内容");await expect(foreign).not.toContainText("EDITED SUMMARY");await other.close();
});
test("a browser still on a version 1 local database keeps its note and gains its stored summary",async({page})=>{
  await login(page);const name=`V13 upgrade ${Date.now()}`;await createLocalFolder(page,name);
  const id=Number(page.url().split("/").pop());
  // Leaving the app releases the database. Replace it with what released code leaves behind:
  // structure version 1, one body and no summaries.
  await page.goto("/api/health");
  const seeded=await page.evaluate(async id=>{
    const session=await (await fetch("/api/session")).json() as {user?:{id:string}},userId=session.user?.id;
    const remove=async()=>{for(let attempt=0;;attempt++){try{await new Promise<void>((resolve,reject)=>{const req=indexedDB.deleteDatabase("uranus-local-content");req.onsuccess=()=>resolve();req.onerror=()=>reject(req.error);req.onblocked=()=>reject(new Error("still open"));});return;}catch(error){if(attempt>=9)throw error;await new Promise(done=>setTimeout(done,200));}}};
    await remove();
    await new Promise<void>((resolve,reject)=>{const req=indexedDB.open("uranus-local-content",1);req.onupgradeneeded=()=>{for(const name of ["documents","metadata","leases","barriers","preparations","versions","attachments","recovery","batches","locks"]){const store=req.result.createObjectStore(name,{keyPath:["documents","metadata","leases","barriers"].includes(name)?["userId","noteId"]:["userId","id"]});store.createIndex("user","userId");}void req.transaction!.objectStore("documents").add({userId,noteId:id,title:"",content:{type:"doc",content:[{type:"paragraph"},{type:"paragraph",content:[{type:"text",text:"LEGACY SUMMARY LINE"}]}]},contentSchemaVersion:15,localRevision:1,editSequence:1,updatedAt:Date.now(),serverRevision:1,pendingSequence:0,acknowledgedSequence:0,needsTouch:0,fields:{}});};req.onsuccess=()=>{req.result.close();resolve();};req.onerror=()=>reject(req.error);});
    return Boolean(userId);
  },id);
  expect(seeded).toBe(true);
  await page.goto("/");await page.getByRole("button",{name:`本机笔记本 ${name} (1)`,exact:true}).click();
  const row=page.locator(`[data-note-id="${id}"]`);
  await expect(row).toContainText("LEGACY SUMMARY LINE");await expect(row).not.toContainText("此浏览器没有本机内容");
  // The row read a stored summary, and the body it was derived from is still there.
  const kept=await page.evaluate(async id=>{
    const userId=((await (await fetch("/api/session")).json() as {user:{id:string}})).user.id;
    return new Promise<{version:number;summary:{noteId:number;text:string}|undefined;body:string}>((resolve,reject)=>{const req=indexedDB.open("uranus-local-content");req.onsuccess=()=>{const database=req.result;database.onversionchange=()=>database.close();const out={version:database.version,summary:undefined as {noteId:number;text:string}|undefined,body:""};const summary=database.transaction("summaries").objectStore("summaries").get([userId,id]);summary.onsuccess=()=>{out.summary=summary.result;const body=database.transaction("documents").objectStore("documents").get([userId,id]);body.onsuccess=()=>{out.body=JSON.stringify(body.result?.content);database.close();resolve(out);};};};req.onerror=()=>reject(req.error);});
  },id);
  expect(kept.version).toBe(2);expect(kept.summary).toMatchObject({noteId:id,text:"LEGACY SUMMARY LINE"});expect(kept.body).toContain("LEGACY SUMMARY LINE");
  await row.locator(".note-row").click();await expect(page.locator(".prose-editor")).toContainText("LEGACY SUMMARY LINE");
});
