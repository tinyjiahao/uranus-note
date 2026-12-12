import { validateAndDeriveContent } from "../../shared/content";
import { LocalDatabase, type LocalDocument, type Lease, type Recovery } from "./database";
import { LocalNoteSaveQueue, type LocalSaveStatus } from "./saveQueue";
import { identity, identityTabId, onBeforeIdentityChange, onIdentityChange, lockIdentity } from "../state/identity";
import { createLocalNoteMetadata, patchLocalNoteMetadata, getSession, lastSessionVerification, sessionExpiry, localActivity, uuidv7, getNoteMetadata, type AttachmentDto } from "../api/client";
import { hasRecentInteraction } from "../state/sessionActivity";
import { useUiStore } from "../state/ui";
import type { ContentNode, NoteDetail } from "../../shared/dto";

export const localDatabase=new LocalDatabase(()=>{const who=identity();return who.userId ? {userId:who.userId,epoch:who.epoch,expiresAt:sessionExpiry()} : null;},code=>{
  for(const controller of controllers.values())controller.fail(code);
});
export const controllers=new Map<number,LocalController>();
const channel=typeof BroadcastChannel!=="undefined"?new BroadcastChannel("uranus-local-state"):undefined;
export function notifyLocalChange(noteId:number){channel?.postMessage({userId:identity().userId,noteId,sender:identityTabId});}
if(channel)channel.onmessage=event=>{
  if(event.data?.userId!==identity().userId || event.data?.sender===identityTabId || !Number.isSafeInteger(event.data?.noteId))return;
  const controller=controllers.get(event.data.noteId);
  if(controller?.lease)void localDatabase.verifyWriter(controller.lease).catch(error=>controller.fail(error.message));
};
const recoveryMemory=new Map<string,{record:Recovery;commit:()=>Promise<void>}>();
export const pendingRecovery=()=>[...recoveryMemory.values()].filter(item=>item.record.userId===identity().userId);
export class LocalController {
  queue:LocalNoteSaveQueue | undefined;
  lease:Lease | undefined;
  document:LocalDocument | undefined;
  status:LocalSaveStatus={local:"saved",metadata:"synced"};
  error="";
  blocked=false;
  private timer:ReturnType<typeof setInterval> | undefined;
  private syncing=false;
  private lastSync=0;
  private lastCollection=0;
  titleMismatch=false;
  private listeners=new Set<()=>void>();
  private version=0;
  constructor(public metadata:NoteDetail) {}
  subscribe=(listener:()=>void)=>{this.listeners.add(listener);return()=>this.listeners.delete(listener);};
  snapshot=()=>this.version;
  notify=()=>{this.version++;this.listeners.forEach(fn=>fn());};
  async open(takeover=false) {
    controllers.set(this.metadata.id,this);
    this.document=await localDatabase.read(this.metadata.id);
    if(this.document)validateAndDeriveContent(this.document.content,this.document.contentSchemaVersion);
    if (!this.document || this.metadata.deletedAt!==null) {this.notify();return;}
    try {
      this.lease=await localDatabase.lease(this.metadata.id,identityTabId,takeover);
      await localDatabase.rememberMetadata(this.lease,this.metadata);
      this.document=(await localDatabase.read(this.metadata.id))!;
      this.titleMismatch=!this.document.fields.title && this.document.title!==this.metadata.title;
      notifyLocalChange(this.metadata.id);
      const current=this.document;
      this.queue=new LocalNoteSaveQueue(localDatabase,this.lease,current,async(id,payload)=>{
        const result=await patchLocalNoteMetadata(id,payload);
        await localDatabase.verifyWriter(this.lease!);await localDatabase.rememberMetadata(this.lease!,result.note);this.metadata=result.note;
        window.dispatchEvent(new Event("uranus-local-metadata"));return result;
      },status=>{const wasSaving=this.status.local==="saving";this.status=status;this.notify();if(wasSaving && status.local==="saved"){localActivity();void this.persist().catch(()=>{});}});
      this.error="";this.blocked=false;
      clearInterval(this.timer);
      this.timer=setInterval(()=>{void this.tick();},10000);
      // A fixed in-flight operation is resolved before this queue sends newer intents.
      void this.queue.sync(true).catch(error=>{this.error=error.message;this.notify();});
      this.notify();
    } catch(error) {this.blocked=true;this.error=(error as Error).message;this.notify();}
  }
  private async tick() {
    if (!this.lease || document.visibilityState!=="visible")return;
    try {
      await localDatabase.renew(this.lease);
      if (!this.syncing && Date.now()-this.lastSync>=useUiStore.getState().syncIntervalSeconds*1000) {
        this.syncing=true;this.lastSync=Date.now();
        try{await this.queue?.sync(false);}finally{this.syncing=false;}
      }
    } catch(error) {if((error as Error).message.startsWith("LOCAL_"))this.fail((error as Error).message);}
  }
  enqueue(content:ContentNode) {if(!this.queue || this.blocked)throw new Error(this.error || "LOCAL_CONTENT_MISSING");this.queue.enqueue(content);}
  async persist() {
    await this.queue?.persist();
    this.document=await localDatabase.read(this.metadata.id);localActivity();
    if(typeof window!=="undefined")window.dispatchEvent(new CustomEvent("uranus-local-saved",{detail:{noteId:this.metadata.id}}));
    this.titleMismatch=!!this.document && !this.document.fields.title && this.document.title!==this.metadata.title;
    if(this.lease)await localDatabase.snapshot(this.lease,crypto.randomUUID()).catch(()=>{this.error="LOCAL_HISTORY_FAILED";});
    if(this.lease && Date.now()-this.lastCollection>3600000){this.lastCollection=Date.now();await localDatabase.collectAttachments(this.lease).catch(()=>{});}
    this.notify();
  }
  async flush() {await this.persist();await this.queue?.sync(true);}
  capture() {
    const buffer=this.queue?.getUnsaved();if(!buffer || !this.lease || !this.queue)return;
    try {
      const capture=localDatabase.captureRecovery(this.lease,this.queue.localRevision,buffer.sequence,buffer.content);
      recoveryMemory.set(capture.record.id,capture);
      void capture.commit().then(()=>recoveryMemory.delete(capture.record.id),()=>{});
    }catch{/* Queue buffer remains in this controller until its owner can recover it. */}
  }
  fail(code:string) {this.blocked=true;this.capture();this.queue?.stop();clearInterval(this.timer);this.error=code;this.notify();}
  async close() {
    this.blocked=true;this.notify();
    try{await this.flush();}catch{this.capture();}
    this.queue?.stop();clearInterval(this.timer);
    if(this.lease)await localDatabase.release(this.lease).catch(()=>{});
    controllers.delete(this.metadata.id);
  }
}
export async function openLocal(note:NoteDetail,takeover=false) {
  const existing=controllers.get(note.id);
  if(existing && !takeover)return existing;
  if(existing)await existing.close();
  const controller=new LocalController(note);controllers.set(note.id,controller);await controller.open(takeover);return controller;
}
export async function flushLocalControllers() {
  for(const controller of controllers.values())await controller.flush();
}
export async function releaseLocalControllers() {for(const controller of [...controllers.values()]){if(controller.queue?.getUnsaved())await controller.persist();await controller.close();}}
export async function createLocal(folderId:number,content:ContentNode={type:"doc",content:[{type:"paragraph"},{type:"paragraph"}]},operationId=uuidv7()) {
  const db=localDatabase.scoped(),preparation=await db.prepare(operationId,folderId,content);
  db.assertActive();const note=await createLocalNoteMetadata(preparation.payload);
  await db.finishCreation(operationId,note.id,note.revision);return note;
}
const dto=(item:{id:string;noteId:number;fileName:string;mime:string;size:number}):AttachmentDto=>({...item,etag:null,url:`/api/attachments/${item.id}`});
export async function localUpload(id:number,file:File) {
  const controller=controllers.get(id);if(!controller?.lease)throw new Error("LOCAL_LEASE_REQUIRED");
  const attachment=await localDatabase.addAttachment(file,file.name,controller.lease);
  await localDatabase.verifyWriter(controller.lease);return dto(attachment);
}
export async function localCopy(sourceId:string,noteId:number) {
  const source=await localDatabase.attachment(sourceId);
  return localUpload(noteId,new File([source.blob],source.fileName,{type:source.mime}));
}
onBeforeIdentityChange(()=>{localDatabase.abortTransactions();for(const controller of controllers.values()){controller.capture();controller.queue?.stop();}});
onIdentityChange(()=>{for(const controller of controllers.values())controller.fail("LOCAL_IDENTITY_LOCKED");controllers.clear();});
export function installLocalSessionGuard() {
  let pending:Promise<unknown> | undefined;
  let nextValidationAttempt=0;
  const unverified=()=>{for(const controller of controllers.values()){controller.error="LOCAL_SESSION_UNVERIFIED";controller.notify();}};
  const verified=()=>{for(const controller of controllers.values())if(controller.error==="LOCAL_SESSION_UNVERIFIED"){controller.error="";controller.notify();}localActivity();};
  const check=()=>{
    if(!identity().userId)return;
    if(sessionExpiry() && Date.now()>=sessionExpiry()){lockIdentity();return;}
    if(document.visibilityState!=="visible" || Date.now()-lastSessionVerification()<300000 || pending || Date.now()<nextValidationAttempt)return;
    if(!hasRecentInteraction())return;
    nextValidationAttempt=Date.now()+60000;pending=getSession().then(session=>{if(!session.authenticated)lockIdentity();else verified();}).catch(unverified).finally(()=>{pending=undefined;});
  };
  const visibility=()=>{if(sessionExpiry() && Date.now()>=sessionExpiry()){lockIdentity();return;}if(document.visibilityState==="visible" && identity().userId && Date.now()-lastSessionVerification()>=300000 && !pending)pending=getSession().then(session=>{if(!session.authenticated)lockIdentity();else verified();}).catch(unverified).finally(()=>{pending=undefined;});};
  const timer=setInterval(check,1000);document.addEventListener("visibilitychange",visibility);
  const persist=()=>{for(const controller of controllers.values())void controller.persist().then(()=>controller.lease?localDatabase.release(controller.lease):undefined).catch(()=>{});};
  const unload=(event:BeforeUnloadEvent)=>{if([...controllers.values()].some(controller=>controller.queue?.getUnsaved())){persist();event.preventDefault();}};
  window.addEventListener("pagehide",persist);window.addEventListener("beforeunload",unload);
  return()=>{clearInterval(timer);document.removeEventListener("visibilitychange",visibility);window.removeEventListener("pagehide",persist);window.removeEventListener("beforeunload",unload);};
}
export async function localMetadata(note:NoteDetail,patch:{pinned?:boolean;starred?:boolean;folder_id?:number}) {
  const controller=controllers.get(note.id);
  if(controller?.queue && controller.lease) {
    await controller.persist();await localDatabase.intent(controller.lease,patch);await controller.queue.sync(true);controller.notify();return controller.metadata;
  }
  const lease=await localDatabase.lease(note.id,identityTabId);
  const renew=setInterval(()=>{if(document.visibilityState==="visible")void localDatabase.renew(lease).catch(()=>{});},10000);
  try {
    await localDatabase.metadataOnly(note.id,note.revision);
    const queue=new LocalNoteSaveQueue(localDatabase,lease,{editSequence:0,localRevision:0},async(id,payload)=>patchLocalNoteMetadata(id,payload),()=>{});
    await localDatabase.intent(lease,patch);await queue.sync(true);queue.stop();
    const current=await getNoteMetadata(note.id);
    if(controller){controller.metadata=current;controller.notify();}return current;
  }finally{clearInterval(renew);await localDatabase.release(lease);}
}

export async function persistBeforeNavigation(action:()=>void) {
  try{for(const controller of controllers.values())if(controller.queue?.getUnsaved())await controller.persist();action();}
  catch(error){window.dispatchEvent(new CustomEvent("uranus-editor-error",{detail:(error as Error).message}));}
}

export async function retryRecovery(id:string){const item=recoveryMemory.get(id);if(!item || item.record.userId!==identity().userId)throw new Error("LOCAL_IDENTITY_LOCKED");await item.commit();recoveryMemory.delete(id);}
