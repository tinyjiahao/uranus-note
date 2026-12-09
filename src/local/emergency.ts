import type { ContentNode } from "../../shared/dto";
import { validateAndDeriveContent } from "../../shared/content";
import { writeLocalVolumes, type ArchiveEntry } from "../../shared/localArchive";
import { localDatabase } from "./runtime";
import type { ArchiveFile } from "./archive";
/** Explicitly incomplete rescue export; never emits a full-archive marker. */
export async function* emergencyArchive(content:ContentNode,signal?:AbortSignal):AsyncGenerator<ArchiveFile> {
  const captured=structuredClone(content),id=crypto.randomUUID();
  const missing:string[]=[];
  async function* entries():AsyncGenerator<ArchiveEntry> {
    signal?.throwIfAborted();
    yield {path:`data/recovery/${id}.json`,bytes:new TextEncoder().encode(JSON.stringify({emergency:true,includesHistory:false,content:captured,contentSchemaVersion:15}))};
    for(const attachmentId of validateAndDeriveContent(captured,15).attachmentIds) {
      signal?.throwIfAborted();
      try{const item=await localDatabase.attachment(attachmentId);yield {path:`data/attachments/${item.id}.bin`,bytes:new Uint8Array(await item.blob.arrayBuffer())};yield {path:`data/attachments/${item.id}.json`,bytes:new TextEncoder().encode(JSON.stringify({id:item.id,fileName:item.fileName,mime:item.mime,size:item.size}))};}
      catch(error){if((error as Error).message==="LOCAL_IDENTITY_LOCKED")throw error;missing.push(attachmentId);}
    }
    yield {path:`data/recovery/${id}-scope.json`,bytes:new TextEncoder().encode(JSON.stringify({emergency:true,includesHistory:false,missingAttachments:missing,complete:false}))};
  }
  for await(const volume of writeLocalVolumes(id,entries())){signal?.throwIfAborted();yield {name:`emergency-${volume.name}`,blob:volume.blob,kind:"volume"};}
}
