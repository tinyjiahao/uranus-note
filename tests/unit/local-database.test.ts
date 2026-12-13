import { IDBFactory, IDBObjectStore, IDBKeyRange } from "fake-indexeddb";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { LocalDatabase, LOCAL_DATABASE_VERSION, type LocalIdentity } from "../../src/local/database";
import { LocalNoteSaveQueue } from "../../src/local/saveQueue";
import { projectLocalTitle, normalizeLocalTitle } from "../../shared/localNotes";
const doc = (title: string, body = "private body") => ({type:"doc",content:[{type:"paragraph",content:title ? [{type:"text",text:title}] : []},{type:"paragraph",content:[{type:"text",text:body}]}]});
let who: LocalIdentity | null, db: LocalDatabase;
beforeEach(() => { vi.stubGlobal("indexedDB",new IDBFactory()); vi.stubGlobal("IDBKeyRange",IDBKeyRange); who = {userId:"a",epoch:1,expiresAt:Date.now()+3600000}; db = new LocalDatabase(() => who); });
afterEach(() => { db.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
async function seed() { await db.prepare("prepare",1,doc("Title")); await db.finishCreation("prepare",12,1); return db.lease(12,"tab-a"); }
it("never falls back to body or attachment names for a blank title", () => {
  expect(projectLocalTitle(doc("")).title).toBe("");
  const table = {type:"table",content:[]}; expect(projectLocalTitle({type:"doc",content:[table]})).toEqual({title:"",content:{type:"doc",content:[{type:"paragraph"},table]}});
  expect(projectLocalTitle({type:"doc",content:[{type:"paragraph",content:[{type:"inlineFile",attrs:{fileName:"secret"}}]}]}).content.content).toHaveLength(2);
  expect(Array.from(normalizeLocalTitle("😀".repeat(300)))).toHaveLength(256);
  expect(normalizeLocalTitle(" e\u0301\r\nX ")).toBe("é X");
});
it("persists fixed creation data, rejects changed retries and never overwrites committed edits", async () => {
  const lease = await seed(); await db.save(lease,1,1,doc("New"));
  await db.finishCreation("prepare",12,1); expect((await db.read(12))?.title).toBe("New");
  await expect(db.prepare("prepare",1,doc("different"))).rejects.toMatchObject({code:"LOCAL_OPERATION_PAYLOAD_CHANGED"});
});
it("fences concurrent writers, stale revisions and deletion resurrection", async () => {
  const a = await seed(); await expect(db.lease(12,"tab-b")).rejects.toMatchObject({code:"LOCAL_NOTE_BUSY"});
  const b = await db.lease(12,"tab-b",true);
  await expect(db.save(a,1,1,doc("stale"))).rejects.toMatchObject({code:"LOCAL_LEASE_LOST"});
  await db.save(b,1,1,doc("new"));
  await expect(db.save(b,1,2,doc("stale"))).rejects.toMatchObject({code:"LOCAL_REVISION_CONFLICT"});
  await expect(db.barrier(12,"delete")).rejects.toMatchObject({code:"LOCAL_NOTE_BUSY"});
  await db.release(b);await db.barrier(12,"delete");
  await expect(db.save(b,2,2,doc("resurrect"))).rejects.toMatchObject({code:"LOCAL_DELETE_BARRIER"});
  expect((await db.read(12))?.title).toBe("new");
});
it("older receipts cannot acknowledge later title or body edits; takeover resolves the fixed request", async () => {
  const a = await seed(); await db.save(a,1,1,doc("A"));
  const first = await db.prepareSync(a,"operation-a",true);
  await db.save(a,2,2,doc("B")); const b = await db.lease(12,"tab-b",true);
  expect(await db.prepareSync(b,"operation-b",true)).toEqual(first);
  await expect(db.acknowledge(a,"operation-a",2)).rejects.toMatchObject({code:"LOCAL_LEASE_LOST"});
  const result = await db.acknowledge(b,"operation-a",2);
  expect(result.fields.title?.value).toBe("B"); expect(result.needsTouch).toBe(2);
  const second = await db.prepareSync(b,"operation-b",true); expect(second?.payload).toMatchObject({title:"B",expected_revision:2});
  await db.acknowledge(b,"operation-b",3); expect(await db.prepareSync(b,"operation-c",true)).toBeNull();
});
it("plain body saves do not automatically schedule touch, but explicit flush does", async () => {
  const lease = await seed(); await db.save(lease,1,1,doc("Title","changed body"));
  expect(await db.prepareSync(lease,"op1",false)).toBeNull();
  expect((await db.prepareSync(lease,"op2",true))?.payload).toEqual({operation_id:"op2",expected_revision:1,touch:true});
});
it("quota failure rolls back content and state together, and expired identity locks access", async () => {
  const lease = await seed(); const put = vi.spyOn(IDBObjectStore.prototype,"put").mockImplementation(() => { throw new DOMException("full","QuotaExceededError"); });
  await expect(db.save(lease,1,1,doc("lost"))).rejects.toMatchObject({name:"QuotaExceededError"}); put.mockRestore();
  expect((await db.read(12))?.localRevision).toBe(1);
  who = {...who!,expiresAt:0}; await expect(db.read(12)).rejects.toMatchObject({code:"LOCAL_IDENTITY_LOCKED"});
  who = {userId:"b",epoch:2,expiresAt:Date.now()+60000}; expect(await db.read(12)).toBeUndefined();
});
it("retains historical attachment references and rejects a missing blob atomically",async()=>{
  const lease=await seed();const item=await db.addAttachment(new Blob(["private"],{type:"text/plain"}),"private.txt",lease);
  const content=doc("Title");content.content.push({type:"paragraph",content:[{type:"inlineFile",attrs:{attachmentId:item.id,fileName:item.fileName,mime:item.mime,size:item.size}}]} as never);
  await db.save(lease,1,1,content);await db.snapshot(lease,"history",true);await db.save(lease,2,2,doc("Title"));
  expect((await db.attachment(item.id)).unreferencedAt).toBeNull();
  const bad=structuredClone(content);(bad.content[2]!.content[0] as unknown as {attrs:{attachmentId:string}}).attrs.attachmentId="local-missing";
  await expect(db.save(lease,3,3,bad)).rejects.toMatchObject({code:"LOCAL_ATTACHMENT_MISSING"});expect((await db.read(12))?.editSequence).toBe(2);
});
it("snapshot locking refuses active writers and blocks all captured mutations",async()=>{
  const lease=await seed();await expect(db.lockSnapshot("export")).rejects.toMatchObject({code:"LOCAL_SNAPSHOT_WRITERS_ACTIVE"});await db.release(lease);
  const lock=await db.lockSnapshot("export");await expect(db.prepare("new",1,doc("new"))).rejects.toMatchObject({code:"LOCAL_SNAPSHOT_LOCKED"});
  await expect(db.lease(12,"tab-b")).rejects.toMatchObject({code:"LOCAL_SNAPSHOT_LOCKED"});
  const records=[];for await(const row of db.scan("documents",lock))records.push(row);expect(records).toHaveLength(1);
  await db.unlockSnapshot(lock);await expect(db.renewSnapshot(lock)).rejects.toMatchObject({code:"LOCAL_SNAPSHOT_LOST"});
});
it("forced lock rescue remains under the captured account and cannot cross a delete barrier",async()=>{
  const lease=await seed(),capture=db.captureRecovery(lease,1,1,doc("unsaved"));who=null;await capture.commit();
  who={userId:"b",epoch:2,expiresAt:Date.now()+60000};const foreign=[];for await(const item of db.scan("recovery"))foreign.push(item);expect(foreign).toHaveLength(0);
  who={userId:"a",epoch:3,expiresAt:Date.now()+60000};await db.release(lease);await db.barrier(12,"delete");await expect(capture.commit()).rejects.toMatchObject({code:"LOCAL_DELETE_BARRIER"});
});
it("metadata-only changes never manufacture an empty authoritative document",async()=>{
  await db.metadataOnly(25,3);const lease=await db.lease(25,"tab");await db.intent(lease,{starred:true});
  expect((await db.prepareSync(lease,"meta",false))?.payload).toEqual({operation_id:"meta",expected_revision:3,starred:true});
  await db.acknowledge(lease,"meta",4);expect(await db.read(25)).toBeUndefined();
});
it("keeps old data through an aborted upgrade and refuses to downgrade a newer database",async()=>{
  await seed();db.close();
  await new Promise<void>(resolve=>{const upgrade=indexedDB.open("uranus-local-content",LOCAL_DATABASE_VERSION+1);upgrade.onupgradeneeded=()=>{upgrade.result.createObjectStore("temporary");upgrade.transaction!.abort();};upgrade.onerror=()=>resolve();});
  db=new LocalDatabase(()=>who);expect((await db.read(12))?.title).toBe("Title");let notified="";
  const old=new LocalDatabase(()=>who,code=>{notified=code;});await old.open();
  const newer=await new Promise<IDBDatabase>((resolve,reject)=>{const upgrade=indexedDB.open("uranus-local-content",LOCAL_DATABASE_VERSION+1);upgrade.onupgradeneeded=()=>upgrade.result.createObjectStore("added");upgrade.onsuccess=()=>resolve(upgrade.result);upgrade.onerror=()=>reject(upgrade.error);});
  expect(notified).toBe("LOCAL_DATABASE_UPGRADE");await expect(old.read(12)).rejects.toMatchObject({code:"LOCAL_DATABASE_UPGRADE"});
  const legacy=new LocalDatabase(()=>who);await expect(legacy.read(12)).rejects.toMatchObject({name:"VersionError"});
  const row=await new Promise<{title:string}>(resolve=>{const req=newer.transaction("documents").objectStore("documents").get(["a",12]);req.onsuccess=()=>resolve(req.result);});expect(row.title).toBe("Title");newer.close();old.close();legacy.close();
});
it("records server metadata without changing the local title or settling an unknown request",async()=>{
  const lease=await seed();await db.save(lease,1,1,doc("pending title"));const flight=await db.prepareSync(lease,"fixed",true);
  await db.rememberMetadata(lease,{id:12,folderId:2,title:"other device",pinned:true,starred:true,revision:9,updatedAt:123,deletedAt:null});
  const result=await db.read(12);expect(result?.title).toBe("pending title");expect(result?.sourceMetadata?.title).toBe("other device");expect(result?.serverRevision).toBe(1);expect(result?.flight).toEqual(flight);
});
it("requires an unchanged explicit staging scope and preserves completed documents",async()=>{
  await seed();await db.putBatch({id:"batch",kind:"restore",status:"staging"});await db.putBatch({id:"part",batchId:"batch",blob:new Blob(["private"])});
  const count=await db.discardStaging("batches","batch");expect(count).toBe(2);await db.putBatch({id:"part2",batchId:"batch",blob:new Blob(["more"])});
  await expect(db.discardStaging("batches","batch",count)).rejects.toMatchObject({code:"LOCAL_STAGING_CHANGED"});
  await db.discardStaging("batches","batch",3);expect(await db.batchRecord("part")).toBeUndefined();expect((await db.read(12))?.title).toBe("Title");
});

it("drains newer field intents only after the fixed in-flight receipt",async()=>{
  const lease=await seed();await db.save(lease,1,1,doc("A"));const calls:Record<string,unknown>[]=[];
  let release!:()=>void,started!:()=>void;const sent=new Promise<void>(resolve=>{started=resolve;}),wait=new Promise<void>(resolve=>{release=resolve;});
  const queue=new LocalNoteSaveQueue(db,lease,(await db.read(12))!,async(_id,payload)=>{calls.push(payload);if(calls.length===1){started();await wait;}return {applied_revision:Number(payload.expected_revision)+1};},()=>{});
  const sync=queue.sync(true);await sent;await db.intent(lease,{starred:true});release();await sync;
  expect(calls).toHaveLength(2);expect(calls[1]).toMatchObject({starred:true,expected_revision:2});expect(calls[1]).not.toHaveProperty("title");expect((await db.read(12))?.fields).toEqual({});queue.stop();
});
it("rejects a late sender receipt and lets the new lease holder settle its original operation",async()=>{
  const old=await seed();await db.save(old,1,1,doc("A"));let release!:()=>void,started!:()=>void;
  const sent=new Promise<void>(resolve=>{started=resolve;}),wait=new Promise<void>(resolve=>{release=resolve;});let operation="";
  const queue=new LocalNoteSaveQueue(db,old,(await db.read(12))!,async(_id,payload)=>{operation=String(payload.operation_id);started();await wait;return {applied_revision:2};},()=>{});
  const sync=queue.sync(true);const rejected=expect(sync).rejects.toMatchObject({code:"LOCAL_LEASE_LOST"});await sent;const current=await db.lease(12,"new",true);release();await rejected;
  expect((await db.read(12))?.flight?.operationId).toBe(operation);
  const next=new LocalNoteSaveQueue(db,current,(await db.read(12))!,async(_id,payload)=>{expect(payload.operation_id).toBe(operation);return {applied_revision:2};},()=>{});await next.sync(true);expect((await db.read(12))?.flight).toBeUndefined();queue.stop();next.stop();
});
it("only cancels a definitively rejected delete and fences the old generation",async()=>{
  const old=await seed();await db.release(old);await db.barrier(12,"rejected");
  await expect(db.cancelRejectedDeletion(12,"rejected")).rejects.toMatchObject({code:"LOCAL_DELETE_PROOF_REQUIRED"});
  await db.putBatch({id:"rejected",kind:"deletion",noteId:12,rejected:true});await db.cancelRejectedDeletion(12,"rejected");
  const next=await db.lease(12,"new");expect(next.generation).toBeGreaterThan(old.generation);
  await expect(db.save(old,1,1,doc("old generation"))).rejects.toMatchObject({code:"LOCAL_DELETE_BARRIER"});expect((await db.read(12))?.title).toBe("Title");
});
it("pins multi-step workflow gaps and open cursors to their original identity epoch",async()=>{
  await seed();const scoped=db.scoped(),scan=scoped.scan("documents");await scan.next();
  who={userId:"b",epoch:2,expiresAt:Date.now()+3600000};
  expect(()=>scoped.putBatch({id:"old-import",kind:"restore"})).toThrow("LOCAL_IDENTITY_LOCKED");await expect(scan.next()).rejects.toMatchObject({code:"LOCAL_IDENTITY_LOCKED"});expect(await db.batchRecord("old-import")).toBeUndefined();
  who={userId:"a",epoch:3,expiresAt:Date.now()+3600000};expect(()=>scoped.assertActive()).toThrow("LOCAL_IDENTITY_LOCKED");expect((await db.read(12))?.title).toBe("Title");
});

// Structure version 2 keeps a display-only summary beside every body.
// A browser still on version 1: the same ten stores, and no summaries.
async function version1Browser(seedRecords:(tx:IDBTransaction)=>void) {
  await new Promise<void>((resolve,reject)=>{
    const req=indexedDB.open("uranus-local-content",1);
    req.onupgradeneeded=()=>{
      for(const name of ["documents","metadata","leases","barriers","preparations","versions","attachments","recovery","batches","locks"]){
        if(req.result.objectStoreNames.contains(name))continue;
        const store=req.result.createObjectStore(name,{keyPath:["documents","metadata","leases","barriers"].includes(name)?["userId","noteId"]:["userId","id"]});
        store.createIndex("user","userId");if(["versions","attachments","recovery"].includes(name))store.createIndex("note",["userId","noteId"]);
      }
      seedRecords(req.transaction!);
    };
    req.onsuccess=()=>{req.result.close();resolve();};req.onerror=()=>reject(req.error);
  });
}
const legacyDocument={userId:"a",noteId:12,title:"Legacy title",content:doc("Legacy title","LEGACY SUMMARY LINE"),contentSchemaVersion:15,localRevision:4,editSequence:9,updatedAt:1,serverRevision:2,pendingSequence:1,acknowledgedSequence:0,needsTouch:9,fields:{title:{sequence:1,value:"Legacy title"}}};
function raw<T>(run:(database:IDBDatabase)=>Promise<T>|T):Promise<T> {
  return new Promise<T>((resolve,reject)=>{
    const req=indexedDB.open("uranus-local-content");
    req.onsuccess=()=>{const database=req.result;database.onversionchange=()=>database.close();let work:Promise<T>;try{work=Promise.resolve(run(database));}catch(error){database.close();reject(error);return;}work.then(value=>{database.close();resolve(value);},error=>{database.close();reject(error);});};
    req.onerror=()=>reject(req.error);
  });
}
const get=<T>(database:IDBDatabase,store:string,key:IDBValidKey)=>new Promise<T|undefined>((resolve,reject)=>{const req=database.transaction(store).objectStore(store).get(key);req.onsuccess=()=>resolve(req.result as T|undefined);req.onerror=()=>reject(req.error);});
// Records which stores each lookup opens.
function opened() {
  const original=IDBObjectStore.prototype.get,names:string[]=[];
  vi.spyOn(IDBObjectStore.prototype,"get").mockImplementation(function(this:IDBObjectStore,...args:Parameters<IDBObjectStore["get"]>){names.push(this.name);return original.apply(this,args);});
  return names;
}
it("stores each summary beside its body, so list reads never open the body",async()=>{
  const lease=await seed();
  expect(await db.summaries([12,999])).toEqual([{text:"private body"},null]);
  const names=opened();
  expect(await db.summaries([12,999])).toEqual([{text:"private body"},null]);
  // Only an id without a stored summary is looked up in the bodies.
  expect(names).toEqual(["summaries","summaries","documents"]);vi.restoreAllMocks();
  await db.save(lease,1,1,doc("Title","edited body"));expect(await db.summaries([12])).toEqual([{text:"edited body"}]);
  await db.save(lease,2,2,doc("Only a title",""));expect(await db.summaries([12])).toEqual([{text:""}]);
  who=null;await expect(db.summaries([12])).rejects.toMatchObject({code:"LOCAL_IDENTITY_LOCKED"});
  who={userId:"b",epoch:2,expiresAt:Date.now()+60000};expect(await db.summaries([12])).toEqual([null]);
});
it("history restore, recovery and archive restore keep the stored summary in step",async()=>{
  const lease=await seed();await db.save(lease,1,1,doc("Title","second body"));
  const capture=db.captureRecovery(lease,2,2,doc("Title","recovered body"));await capture.commit();await db.recover(lease,capture.record.id);
  expect(await db.summaries([12])).toEqual([{text:"recovered body"}]);
  await db.snapshot(lease,"history-1",true);await db.save(lease,3,3,doc("Title","fourth body"));
  expect(await db.summaries([12])).toEqual([{text:"fourth body"}]);
  await db.restore(lease,"history-1","protection",4);expect(await db.summaries([12])).toEqual([{text:"recovered body"}]);
  await db.prepare("restore-op",1,doc("placeholder"));const restored=await db.lease(77,"tab-a");
  await db.installRestored(restored,"restore-op",1,doc("Archived","restored body"),[]);expect(await db.summaries([77])).toEqual([{text:"restored body"}]);
});
it("removing a note's local data removes its summary",async()=>{
  const lease=await seed();await db.release(lease);await db.barrier(12,"delete-op");await db.bindDeletion(12,"delete-op","job");
  await db.cleanup(12,{operationId:"delete-op",jobId:"job",status:"succeeded",completedAt:1,noteId:12},"job");expect(await db.summaries([12])).toEqual([null]);
  await db.prepare("second",1,doc("Second"));await db.finishCreation("second",13,1);await db.release(await db.lease(13,"tab-a"));
  await db.deleteBrowserCopy(13);expect(await db.summaries([12,13])).toEqual([null,null]);
});
it("summarises a body on demand when it has no stored summary",async()=>{
  await seed();await raw(database=>database.transaction("summaries","readwrite").objectStore("summaries").delete(["a",12]));
  const names=opened();
  expect(await db.summaries([12])).toEqual([{text:"private body"}]);expect(names).toEqual(["summaries","documents"]);
});
it("upgrading a version 1 browser keeps every record and stores summaries for existing bodies",async()=>{
  await version1Browser(tx=>{
    void tx.objectStore("documents").add(legacyDocument);
    void tx.objectStore("versions").add({userId:"a",id:"history",noteId:12,content:doc("Legacy title","OLDER VERSION BODY"),contentSchemaVersion:15,title:"Legacy title",createdAt:1,editSequence:3});
    void tx.objectStore("attachments").add({userId:"a",id:"local-file",noteId:12,fileName:"secret.txt",mime:"text/plain",size:7,blob:new Blob(["private"],{type:"text/plain"}),createdAt:1,unreferencedAt:null});
    void tx.objectStore("leases").add({userId:"a",noteId:12,tabId:"old-tab",token:3,expiresAt:0,generation:0});
  });
  expect(LOCAL_DATABASE_VERSION).toBe(2);
  const kept=await db.read(12);expect(kept?.content).toEqual(legacyDocument.content);expect(kept?.fields).toEqual(legacyDocument.fields);
  expect(await raw(database=>database.version)).toBe(2);expect(await raw(database=>Array.from(database.objectStoreNames))).toContain("summaries");
  expect(await raw(database=>get(database,"summaries",["a",12]))).toEqual({userId:"a",noteId:12,text:"LEGACY SUMMARY LINE"});
  const names=opened();expect(await db.summaries([12])).toEqual([{text:"LEGACY SUMMARY LINE"}]);expect(names).toEqual(["summaries"]);vi.restoreAllMocks();
  expect((await db.history(12)).map(item=>item.id)).toEqual(["history"]);expect(await (await db.attachment("local-file")).blob.text()).toBe("private");
  const lease=await db.lease(12,"new-tab",true);await db.save(lease,4,10,doc("Legacy title","edited after the upgrade"));expect(await db.summaries([12])).toEqual([{text:"edited after the upgrade"}]);
});
it("keeps the upgrade when a summary write fails asynchronously, as on a full disk",async()=>{
  await version1Browser(tx=>{void tx.objectStore("documents").add(legacyDocument);});
  // A duplicate add fails as a request error, after the call has returned.
  const add=IDBObjectStore.prototype.add,write=IDBObjectStore.prototype.put;
  const put=vi.spyOn(IDBObjectStore.prototype,"put").mockImplementation(function(this:IDBObjectStore,...args:Parameters<IDBObjectStore["put"]>){
    if(this.name!=="summaries")return write.apply(this,args);
    add.apply(this,args);return add.apply(this,args);
  });
  expect((await db.read(12))?.title).toBe("Legacy title");put.mockRestore();
  expect(await raw(database=>database.version)).toBe(2);expect(await db.summaries([12])).toEqual([{text:"LEGACY SUMMARY LINE"}]);
  const lease=await db.lease(12,"new-tab",true);await db.save(lease,4,10,doc("Legacy title","saved after a refused summary"));
  expect(await raw(database=>get(database,"summaries",["a",12]))).toEqual({userId:"a",noteId:12,text:"saved after a refused summary"});
});
it("keeps the upgrade when the existing bodies cannot be read at all",async()=>{
  await version1Browser(tx=>{void tx.objectStore("documents").add(legacyDocument);});
  // The walk over the bodies fails as a request error after it has started.
  const add=IDBObjectStore.prototype.add,put=IDBObjectStore.prototype.put,walk=IDBObjectStore.prototype.openCursor;
  const open=vi.spyOn(IDBObjectStore.prototype,"openCursor").mockImplementation(function(this:IDBObjectStore,...args:Parameters<IDBObjectStore["openCursor"]>){
    if(this.name!=="documents")return walk.apply(this,args);
    put.call(this,legacyDocument);return add.call(this,legacyDocument) as unknown as IDBRequest<IDBCursorWithValue|null>;
  });
  expect((await db.read(12))?.title).toBe("Legacy title");open.mockRestore();
  expect(await raw(database=>database.version)).toBe(2);
  expect(await raw(database=>get(database,"summaries",["a",12]))).toBeUndefined();expect(await db.summaries([12])).toEqual([{text:"LEGACY SUMMARY LINE"}]);
});
it("skips a summary that cannot be written during the upgrade without failing it",async()=>{
  await version1Browser(tx=>{void tx.objectStore("documents").add(legacyDocument);});
  const write=IDBObjectStore.prototype.put;
  const put=vi.spyOn(IDBObjectStore.prototype,"put").mockImplementation(function(this:IDBObjectStore,...args:Parameters<IDBObjectStore["put"]>){
    if(this.name==="summaries")throw new DOMException("full","QuotaExceededError");
    return write.apply(this,args);
  });
  expect((await db.read(12))?.title).toBe("Legacy title");put.mockRestore();
  expect(await raw(database=>database.version)).toBe(2);
  expect(await raw(database=>get(database,"summaries",["a",12]))).toBeUndefined();expect(await db.summaries([12])).toEqual([{text:"LEGACY SUMMARY LINE"}]);
});

it("reads a body and the attachments its current content references together, without writing, for a copy to the cloud", async () => {
  const lease = await seed();
  const notes = await db.addAttachment(new Blob(["hello"], { type: "text/plain" }), "notes.txt", lease);
  const photo = await db.addAttachment(new Blob([new Uint8Array([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a])], { type: "image/png" }), "photo.png", lease);
  await db.save(lease, 1, 1, { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Title" }] }, { type: "image", attrs: { attachmentId: photo.id, src: `/api/attachments/${photo.id}` } }, { type: "paragraph", content: [{ type: "inlineFile", attrs: { attachmentId: notes.id, fileName: "notes.txt", mime: "text/plain", size: 5 } }] }, { type: "paragraph", content: [{ type: "inlineFile", attrs: { attachmentId: notes.id, fileName: "notes.txt", mime: "text/plain", size: 5 } }] }] });
  // Kept only by an older snapshot: a copy takes what the current body references, nothing else.
  const old = await db.addAttachment(new Blob(["old"], { type: "text/plain" }), "old.txt", lease);
  const source = (await db.copySource(12))!;
  expect(source.document.title).toBe("Title");
  expect([...source.attachments.keys()]).toEqual([photo.id, notes.id]);
  expect(source.attachments.get(notes.id)).toMatchObject({ id: notes.id, noteId: 12, fileName: "notes.txt", mime: "text/plain", size: 5 });
  expect(await source.attachments.get(notes.id)!.blob.text()).toBe("hello");
  expect(source.attachments.get(photo.id)?.blob.size).toBe(8);
  expect(source.attachments.has(old.id)).toBe(false);
  expect(await db.copySource(999)).toBeUndefined();
  expect((await db.attachment(notes.id)).unreferencedAt).toBeNull();
});

