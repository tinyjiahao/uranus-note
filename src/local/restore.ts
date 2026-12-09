import { projectLocalTitle } from "../../shared/localNotes";
import type { ContentNode, NoteDetail } from "../../shared/dto";
import { LocalDatabase, type LocalAttachment } from "./database";
import { parseRecord, staged, stageId, type StagedRecord, type RestoreBatch } from "./archive";
type Mapping={id:string;kind:"restore-map";batchId:string;logical:string;operationId:string;sourceNoteId:number;noteId?:number;revision?:number;complete?:boolean;attachments:Record<string,string>};
type Create=(payload:{operation_id:string;folder_id:number;title:string})=>Promise<NoteDetail>;
/** Persist fixed IDs and receipts before proceeding to the next entity. Mapping
 * is completed for every document before any link is rewritten. */
export async function resumeLocalRestore(db:LocalDatabase,batchId:string,create:Create,newOperation:()=>string,tabId:string,signal?:AbortSignal,onProgress?:(done:number,total:number)=>void) {
  db=db.scoped();
  const batch=await db.batchRecord<RestoreBatch>(batchId);
  if (!batch || !["validated","restoring","complete"].includes(batch.status)) throw new Error("ARCHIVE_NOT_VALIDATED");
  if (batch.status==="complete") return;
  const entities:string[]=[];
  for await (const row of staged(db,batchId)) {
    if (!row.path.endsWith(".json")) continue;
    const item=await parseRecord(row);
    if (["documents","preparations","recovery"].includes(item.kind)) entities.push(row.path);
  }
  await db.putBatch({...batch,status:"restoring"});
  const notes=new Map<number,number>();
  for (const path of entities) {
    signal?.throwIfAborted();
    const source=await parseRecord((await db.batchRecord<StagedRecord>(stageId(batchId,path)))!);
    const id=`${batchId}:mapping:${path}`;
    let mapping=await db.batchRecord<Mapping>(id);
    if (!mapping) {mapping={id,kind:"restore-map",batchId,logical:path,operationId:newOperation(),sourceNoteId:Number(source.data.noteId ?? 0),attachments:{}};await db.putBatch({...mapping});}
    const prep=await db.prepare(mapping.operationId,batch.folderId,source.data.content as ContentNode);
    if (!mapping.noteId) {
      db.assertActive();const receipt=await create(prep.payload);
      mapping={...mapping,noteId:receipt.id,revision:receipt.revision}; await db.putBatch({...mapping});
    }
    if (source.kind==="documents") notes.set(mapping.sourceNoteId,mapping.noteId!);
  }
  let done=0;
  for (const path of entities) {
    signal?.throwIfAborted();
    const source=await parseRecord((await db.batchRecord<StagedRecord>(stageId(batchId,path)))!);
    const mapping=(await db.batchRecord<Mapping>(`${batchId}:mapping:${path}`))!;
    if (mapping.complete) {onProgress?.(++done,entities.length);continue;}
    let lease=await db.lease(mapping.noteId!,tabId);
    try {
      // Every restored entity gets its own Blob copies, including recovery
      // captures that originally shared an attachment with a live document.
      for await (const row of staged(db,batchId)) {
        if (!row.path.startsWith("data/attachments/") || !row.path.endsWith(".json")) continue;
        const item=await parseRecord(row), info=item.data;
        const belongs=source.kind==="preparations" ? info.preparationId===source.data.id : info.noteId===source.data.noteId;
        if (!belongs || mapping.attachments[String(info.id)]) continue;
        signal?.throwIfAborted(); lease=await db.lease(mapping.noteId!,tabId);
        const blob=(await db.batchRecord<StagedRecord>(stageId(batchId,item.blobPath!)))!.blob;
        const attachment=await db.addAttachment(new Blob([blob],{type:String(info.mime)}),String(info.fileName),lease);
        mapping.attachments[String(info.id)]=attachment.id; await db.putBatch({...mapping});
      }
      const rewrite=(node:ContentNode):ContentNode=>{
        if (node.type==="noteLink") {
          const old=Number(node.attrs?.noteId), mapped=notes.get(old);
          if (!mapped) return {type:"text",text:`[${String(node.attrs?.title ?? "Note")} — archive note ${old}, unavailable]`};
          return {...node,attrs:{...node.attrs,noteId:mapped}};
        }
        const result:ContentNode={...node};
        if (node.attrs?.attachmentId) {
          const id=mapping.attachments[String(node.attrs.attachmentId)];
          if (!id) throw new Error("ARCHIVE_ATTACHMENT_MISSING");
          result.attrs={...node.attrs,attachmentId:id,...(["image","inlineImage"].includes(node.type ?? "")?{src:`/api/attachments/${id}`}:{})};
        }
        if (node.content) result.content=node.content.map(rewrite);
        return result;
      };
      const history:Array<{content:ContentNode;contentSchemaVersion:number;createdAt:number;title:string}>=[];
      if (source.kind==="documents") for await (const row of staged(db,batchId)) {
        if (!row.path.startsWith("data/versions/") || !row.path.endsWith(".json")) continue;
        const item=await parseRecord(row); if(item.data.noteId!==source.data.noteId)continue;
        const content=rewrite(item.data.content as ContentNode);
        history.push({content,contentSchemaVersion:Number(item.data.contentSchemaVersion),createdAt:Number(item.data.createdAt),title:projectLocalTitle(content).title});
      }
      lease=await db.lease(mapping.noteId!,tabId);
      await db.installRestored(lease,mapping.operationId,mapping.revision!,rewrite(source.data.content as ContentNode),history);
      mapping.complete=true; await db.putBatch({...mapping}); onProgress?.(++done,entities.length);
    } finally {await db.release(lease).catch(()=>{});}
  }
  // Preserve unfinished imports as fresh, resumable batches in this account.
  // Do not reuse their old service IDs, operations, mappings or verified flags.
  const nested=new Map<string,string>();
  for await(const row of staged(db,batchId)) {
    if(!row.path.startsWith("data/batches/") || !row.path.endsWith(".json"))continue;
    const item=await parseRecord(row);if(item.data.kind!=="restore")continue;
    const key=`${batchId}:rescued:${item.key}`;
    let mapping=await db.batchRecord<{id:string;target:string}>(key);
    if(!mapping){mapping={id:key,target:newOperation()};await db.putBatch({...mapping});}
    nested.set(String(item.data.id),mapping.target);
    await db.putBatch({...item.data,id:mapping.target,folderId:batch.folderId,status:"staging",kind:"restore"});
  }
  for await(const row of staged(db,batchId)) {
    if(!row.path.startsWith("data/batches/") || !row.path.endsWith(".json"))continue;
    const item=await parseRecord(row),target=nested.get(String(item.data.batchId));if(!target)continue;
    const data:Record<string,unknown>={...item.data,batchId:target,verified:false};
    const oldId=String(item.data.id),oldBatch=String(item.data.batchId);
    if(!oldId.startsWith(oldBatch+":"))throw new Error("ARCHIVE_RECORD_INVALID");
    if(item.blobPath)data.blob=(await db.batchRecord<StagedRecord>(stageId(batchId,item.blobPath)))!.blob;
    await db.putBatch({...data,id:target+oldId.slice(oldBatch.length)});
  }
  await db.putBatch({...batch,status:"complete"});
}
