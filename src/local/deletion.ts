import { deletionTargets, getNoteMetadata, localPurge, localTrash, uuidv7 } from "../api/client";
import { localDatabase, controllers, releaseLocalControllers, notifyLocalChange } from "./runtime";
import { identityTabId } from "../state/identity";
import type { NoteListItem } from "../../shared/dto";
type Intent={id:string;kind:"deletion";noteId?:number;revision?:number;jobId?:string;automatic:boolean;rejected?:boolean;status?:string;};
export async function purgeLocal(note:NoteListItem) {
  const controller=controllers.get(note.id);if(controller?.queue?.getUnsaved())await controller.persist();await controller?.close();
  const current=await getNoteMetadata(note.id);
  const intent:Intent={id:uuidv7(),kind:"deletion",noteId:note.id,revision:current.revision,automatic:true};
  await localDatabase.putBatch({...intent});await localDatabase.barrier(note.id,intent.id);notifyLocalChange(note.id);
  return retryDeletion(intent);
}
export async function retryDeletion(intent:Intent) {
  let result;
  try{result=intent.noteId ? await localPurge(intent.noteId,intent.revision!,intent.id) : await localTrash(intent.id);}
  catch(error){if(intent.noteId && (error as {code?:string}).code==="REVISION_CONFLICT")await localDatabase.putBatch({...intent,rejected:true,status:"rejected"});throw error;}
  await localDatabase.putBatch({...intent,jobId:result.job_id});
  if(intent.noteId)await localDatabase.bindDeletion(intent.noteId,intent.id,result.job_id);
  return result;
}
export async function emptyLocalAwareTrash() {
  await releaseLocalControllers();
  const intent:Intent={id:uuidv7(),kind:"deletion",automatic:false};
  await localDatabase.putBatch({...intent});
  const lock=await localDatabase.lockSnapshot(identityTabId);
  let timer:ReturnType<typeof setTimeout> | undefined;
  try {
    const accepted=await Promise.race([localTrash(intent.id),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("LOCAL_DELETE_CONFIRMATION_REQUIRED")),10000);})]);
    // No automatic cleanup after waiting: record the accepted task, then show
    // its authoritative targets for a fresh explicit local confirmation.
    await localDatabase.unlockSnapshot(lock);
    await localDatabase.putBatch({...intent,jobId:accepted.job_id});return accepted;
  }finally{clearTimeout(timer);await localDatabase.unlockSnapshot(lock).catch(()=>{});window.dispatchEvent(new Event("uranus-local-resume"));}
}
export async function reconcileDeletion(jobId:string,confirmRange?: (count:number)=>boolean) {
  let intent:Intent | undefined;
  for await(const item of localDatabase.scan<Intent>("batches"))if(item.kind==="deletion" && item.jobId===jobId)intent=item;
  if(!intent)return;
  const targets=[];let cursor:number | undefined;
  do {const page=await deletionTargets(jobId,cursor);if(page.operation_id!==intent.id)throw new Error("LOCAL_DELETE_PROOF_REQUIRED");targets.push(...page.items.filter(item=>item.storage==="local"));cursor=page.nextCursor ?? undefined;}while(cursor);
  if(!intent.automatic){if(!confirmRange?.(targets.length))return;await releaseLocalControllers();for(const target of targets){await localDatabase.barrier(target.noteId,intent.id);notifyLocalChange(target.noteId);await localDatabase.bindDeletion(target.noteId,intent.id,jobId);}intent.automatic=true;await localDatabase.putBatch({...intent});}
  for(const item of targets)if(item.status==="succeeded")await localDatabase.cleanup(item.noteId,{...item,jobId,operationId:intent.id},jobId);
}

export async function cancelRejectedDeletion(id:string) {
  const intent=await localDatabase.batchRecord<Intent>(id);
  if(!intent?.rejected || !intent.noteId || intent.jobId)throw new Error("LOCAL_DELETE_PROOF_REQUIRED");
  const metadata=await getNoteMetadata(intent.noteId);
  if(metadata.storage!=="local")throw new Error("LOCAL_DELETE_PROOF_REQUIRED");
  await localDatabase.cancelRejectedDeletion(intent.noteId,id);notifyLocalChange(intent.noteId);
  window.dispatchEvent(new Event("uranus-local-resume"));
}
