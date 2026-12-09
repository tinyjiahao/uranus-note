import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach,beforeEach,expect,it,vi } from "vitest";
import { LocalDatabase, type LocalDocument } from "../../src/local/database";
import { exportLocalArchive, stageLocalArchive } from "../../src/local/archive";
import { resumeLocalRestore } from "../../src/local/restore";
import { uuidv7 } from "../../src/api/client";
import type { NoteDetail } from "../../shared/dto";
let db:LocalDatabase;
beforeEach(()=>{vi.stubGlobal("indexedDB",new IDBFactory());vi.stubGlobal("IDBKeyRange",IDBKeyRange);db=new LocalDatabase(()=>({userId:"a",epoch:1,expiresAt:Date.now()+3600000}));});
afterEach(()=>{db.close();vi.unstubAllGlobals();});
it("stages missing volumes incrementally, validates before creation and resumes without duplicates",async()=>{
  const content={type:"doc",content:[{type:"paragraph"},{type:"paragraph",content:[{type:"text",text:"private"}]}]};
  await db.prepare("prep",4,content);await db.finishCreation("prep",1,1);
  const lock=await db.lockSnapshot("backup"),files:File[]=[];
  for await(const part of exportLocalArchive(db,lock))files.push(new File([part.blob],part.name));await db.unlockSnapshot(lock);
  const root=files.find(item=>item.name.endsWith("-complete.json"))!,manifests=files.filter(item=>item.name.endsWith(".json")),volumes=files.filter(item=>item.name.endsWith(".zip")),batch=uuidv7();
  await expect(stageLocalArchive(db,root,manifests,4,batch)).rejects.toThrow("ARCHIVE_MISSING_FILE");
  let calls=0;const create=async()=>{calls++;return {id:500,revision:1} as NoteDetail;};
  await expect(resumeLocalRestore(db,batch,create,uuidv7,"restore")).rejects.toThrow("ARCHIVE_NOT_VALIDATED");expect(calls).toBe(0);
  await stageLocalArchive(db,root,volumes,4,batch);await resumeLocalRestore(db,batch,create,uuidv7,"restore");await resumeLocalRestore(db,batch,create,uuidv7,"restore");
  expect(calls).toBe(1);expect((await db.read(500))?.content).toEqual(content);
});
it("preserves protection history and rejects a stale recovery rather than replacing later edits",async()=>{
  const doc=(text:string)=>({type:"doc",content:[{type:"paragraph",content:[{type:"text",text}]}]});
  await db.prepare("prep",4,doc("old"));await db.finishCreation("prep",1,1);let lease=await db.lease(1,"tab");
  const capture=db.captureRecovery(lease,1,1,doc("recovered"));await capture.commit();await db.recover(lease,capture.record.id);
  expect((await db.read(1))?.title).toBe("recovered");expect((await db.history(1))[0]?.title).toBe("old");
  const stale=db.captureRecovery(lease,2,2,doc("stale"));await stale.commit();await db.save(lease,2,2,doc("newer"));
  await expect(db.recover(lease,stale.record.id)).rejects.toMatchObject({code:"LOCAL_REVISION_CONFLICT"});expect((await db.read(1))?.title).toBe("newer");
});
it("never emits a complete archive after discovering a missing referenced attachment",async()=>{
  const content={type:"doc",content:[{type:"paragraph",content:[{type:"text",text:"Title"}]},{type:"paragraph",content:[] as import("../../shared/dto").ContentNode[]}]};
  await db.prepare("prep",4,content);await db.finishCreation("prep",1,1);const lease=await db.lease(1,"tab");const item=await db.addAttachment(new Blob(["fixture"],{type:"text/plain"}),"file.txt",lease);
  content.content[1]!.content.push({type:"inlineFile",attrs:{attachmentId:item.id,fileName:item.fileName,mime:item.mime,size:item.size}});await db.save(lease,1,1,content);await db.release(lease);
  const connection=await db.open();await new Promise<void>((resolve,reject)=>{const tx=connection.transaction("attachments","readwrite");tx.objectStore("attachments").delete(["a",item.id]);tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);});
  const lock=await db.lockSnapshot("backup");let complete=false;
  await expect(async()=>{for await(const part of exportLocalArchive(db,lock))if(part.kind==="complete")complete=true;}).rejects.toMatchObject({code:"LOCAL_ATTACHMENT_MISSING"});expect(complete).toBe(false);await db.unlockSnapshot(lock);
});
