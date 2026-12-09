import { utf8ByteLength } from "../../shared/binary";
import { localDatabase } from "./runtime";
import { validateAndDeriveContent } from "../../shared/content";
import type { NoteStatsDto } from "../../shared/dto";
import type { LocalAttachment } from "./database";
export async function localStats(noteId:number):Promise<NoteStatsDto> {
  const db=localDatabase.scoped();
  const doc=await db.read(noteId);if(!doc)throw new Error("LOCAL_CONTENT_MISSING");
  const current=new Set(validateAndDeriveContent(doc.content,doc.contentSchemaVersion).attachmentIds),history=new Set<string>(),versions=await db.history(noteId);
  for(const version of versions)for(const id of validateAndDeriveContent(version.content,version.contentSchemaVersion).attachmentIds)history.add(id);
  const total={count:0,size:0},images={count:0,size:0},files={count:0,size:0},historyOnly={count:0,size:0},awaitingCleanup={count:0,size:0};
  for await(const item of db.scan<LocalAttachment>("attachments"))if(item.noteId===noteId){total.count++;total.size+=item.size;const type=item.mime.startsWith("image/")?images:files;type.count++;type.size+=item.size;if(!current.has(item.id)){const bucket=history.has(item.id)?historyOnly:awaitingCleanup;bucket.count++;bucket.size+=item.size;}}
  return {attachments:{...total,images,files,historyOnly,awaitingCleanup},versions:{count:versions.length,latestAt:versions[0]?.createdAt ?? null}};
}

/** Account-scoped logical bytes, excluding IDB/index overhead. Browser quota
 * remains origin-wide and is displayed separately. No all-records allocation. */
export async function localAccountUsage() {
  const db=localDatabase.scoped();
  let bytes=0,documents=0,attachments=0,versions=0;
  for(const store of ["documents","versions","attachments","preparations","recovery","batches"] as const)for await(const item of db.scan<Record<string,unknown>>(store)){
    const {blob,...data}=item;bytes+=utf8ByteLength(JSON.stringify(data));if(blob instanceof Blob)bytes+=blob.size;
    if(store==="documents")documents++;if(store==="attachments")attachments++;if(store==="versions")versions++;
  }
  return {bytes,documents,attachments,versions};
}
