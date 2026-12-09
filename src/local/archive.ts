import { releaseBinaryBuffer } from "../../shared/binary";
import { StoreZip } from "../../shared/zip";
import { archiveHash, readLocalVolume, writeLocalVolumes, LOCAL_ENTRY_BYTES, type ArchiveEntry } from "../../shared/localArchive";
import { LocalDatabase, type SnapshotLock, type StoreName } from "./database";
import { validateAndDeriveContent } from "../../shared/content";
import { isMagicValid, MIME_EXTENSIONS } from "../../shared/files";
import type { ContentNode } from "../../shared/dto";
const encoder=new TextEncoder(), decoder=new TextDecoder("utf-8",{fatal:true});
export type ArchiveFile={name:string;blob:Blob;kind:"volume" | "manifest" | "complete"};
type Reference={name:string;bytes:number;sha256:string};
type Volume=Reference & {volume:number};
type Manifest={backupFormatVersion:1;archiveId:string;snapshotAt:number;complete:true;volumes?:Volume[];chunks?:Reference[]};
type RecordValue={kind:StoreName;key:string | number;data:Record<string,unknown>;blobPath?:string};
const names=["documents","versions","attachments","preparations","recovery","batches"] as const;
const json=(value:unknown)=>encoder.encode(JSON.stringify(value));
const validName=(name:string)=>/^[a-zA-Z0-9_-]+\.(zip|json)$/.test(name);
const validId=(id:string)=>/^[a-zA-Z0-9_-]{1,128}$/.test(id);
/** Yields one downloadable file at a time. The consumer must release its URL
 * before requesting another file; no complete marker exists on cancellation. */
export async function* exportLocalArchive(db:LocalDatabase, lock:SnapshotLock, noteId?:number, signal?:AbortSignal):AsyncGenerator<ArchiveFile> {
  db=db.scoped();
  const archiveId=crypto.randomUUID(), snapshotAt=Date.now(); let shard=0;
  const assert=async()=>{signal?.throwIfAborted();await db.renewSnapshot(lock);};
  const checkedAttachments=new Map<string,{noteId:number;preparationId?:string;fileName:string;mime:string;size:number}>();
  const checkReferences=async(node:ContentNode,raw:Record<string,unknown>,kind:string):Promise<void>=>{
    if(node.attrs?.attachmentId){const id=String(node.attrs.attachmentId);let info=checkedAttachments.get(id);
      if(!info){const item=await db.attachment(id);if(item.blob.size!==item.size)throw new Error("ARCHIVE_ATTACHMENT_INVALID");info={noteId:item.noteId,...(item.preparationId?{preparationId:item.preparationId}:{}),fileName:item.fileName,mime:item.mime,size:item.size};checkedAttachments.set(id,info);}
      if(kind==="preparations"?info.preparationId!==raw.id:info.noteId!==raw.noteId)throw new Error("ARCHIVE_ATTACHMENT_OWNER");
      if(["fileAttachment","inlineFile"].includes(node.type ?? "") && (info.fileName!==node.attrs.fileName || info.mime!==node.attrs.mime || info.size!==node.attrs.size))throw new Error("ARCHIVE_ATTACHMENT_INVALID");
    }
    for(const child of node.content ?? [])await checkReferences(child,raw,kind);
  };
  async function* entries():AsyncGenerator<ArchiveEntry> {
    for (const kind of names) for await (const raw of db.scan<Record<string,unknown>>(kind,lock)) {
      await assert();
      if (noteId!==undefined && raw.noteId!==noteId) continue;
      // Completed preparations duplicate the authoritative document. Keep all
      // incomplete creations, recovery captures and unfinished import batches.
      if (kind==="preparations" && raw.noteId) continue;
      if(kind==="batches") {
        if(!["restore","staged","archive-manifest","archive-volume"].includes(String(raw.kind)))continue;
        if(raw.kind==="restore" && raw.status==="complete")continue;
        if(raw.batchId && (await db.batchRecord<RestoreBatch>(String(raw.batchId)))?.status==="complete")continue;
      }
      if(raw.content && ["documents","versions","preparations","recovery"].includes(kind))await checkReferences(raw.content as ContentNode,raw,kind);
      const original=raw.id as string | undefined ?? Number(raw.noteId);
      const key=validId(String(original)) ? original : await archiveHash(encoder.encode(String(original))), id=String(key);
      if (!validId(id)) throw new Error("ARCHIVE_RECORD_ID");
      const data={...raw}; delete data.userId; delete data.flight;
      delete data.pendingSequence; delete data.acknowledgedSequence;
      const blob=data.blob as Blob | undefined; delete data.blob;
      const record:RecordValue={kind,key,data};
      if (blob) {
        record.blobPath=`data/${kind}/${id}.bin`;
        yield {path:record.blobPath,bytes:new Uint8Array(await blob.arrayBuffer())};
      }
      const bytes=json(record);
      if (bytes.length>LOCAL_ENTRY_BYTES) throw new Error("ARCHIVE_ENTRY_LIMIT");
      yield {path:`data/${kind}/${id}.json`,bytes};
    }
  }
  let leaves:Reference[]=[], volumes:Volume[]=[];
  const makeShard=async(value:Pick<Manifest,"volumes" | "chunks">)=>{
    await assert(); const blob=new Blob([json({backupFormatVersion:1,archiveId,snapshotAt,complete:true,...value})],{type:"application/json"});
    const name=`${archiveId}-manifest-${++shard}.json`;
    return {file:{name,blob,kind:"manifest" as const},ref:{name,bytes:blob.size,sha256:await archiveHash(new Uint8Array(await blob.arrayBuffer()))}};
  };
  for await (const volume of writeLocalVolumes(archiveId,entries())) {
    await assert();
    volumes.push({name:volume.name,volume:volume.volume,bytes:volume.bytes,sha256:volume.sha256});
    yield {name:volume.name,blob:volume.blob,kind:"volume"};
    if (volumes.length===256) { const part=await makeShard({volumes}); leaves.push(part.ref); volumes=[]; yield part.file; }
  }
  if (volumes.length) { const part=await makeShard({volumes}); leaves.push(part.ref); yield part.file; }
  while (leaves.length>256) {
    const next:Reference[]=[];
    for (let i=0;i<leaves.length;i+=256) { const part=await makeShard({chunks:leaves.slice(i,i+256)}); next.push(part.ref); yield part.file; }
    leaves=next;
  }
  await assert();
  yield {name:`${archiveId}-complete.json`,kind:"complete",blob:new Blob([json({backupFormatVersion:1,archiveId,snapshotAt,complete:true,chunks:leaves})],{type:"application/json"})};
}

export type StagedRecord={userId:string;id:string;kind:"staged";batchId:string;path:string;blob:Blob};
export type RestoreBatch={userId?:string;id:string;kind:"restore";archiveId:string;rootHash:string;folderId:number;status:"staging" | "validated" | "restoring" | "complete";createdAt:number};
/** All bytes are validated and stored before any metadata creation is allowed.
 * File objects are lazy references; only one ZIP is decoded at a time. */
export async function stageLocalArchive(db:LocalDatabase, root:File, files:File[], folderId:number, batchId:string, signal?:AbortSignal) {
  db=db.scoped();
  if (root.size>LOCAL_ENTRY_BYTES) throw new Error("ARCHIVE_MANIFEST_LIMIT");
  const rootBytes=new Uint8Array(await root.arrayBuffer()), rootHash=await archiveHash(rootBytes);
  const main=parseManifest(rootBytes); const byName=new Map<string,File>();
  for (const file of [root,...files]) { if (byName.has(file.name) && byName.get(file.name)!==file) throw new Error("ARCHIVE_DUPLICATE_FILE"); byName.set(file.name,file); }
  const existing=await db.batchRecord<RestoreBatch>(batchId);
  if (existing && (existing.rootHash!==rootHash || existing.folderId!==folderId)) throw new Error("ARCHIVE_BATCH_MISMATCH");
  if (existing?.status && existing.status!=="staging") return existing;
  const batch:RestoreBatch={id:batchId,kind:"restore",archiveId:main.archiveId,rootHash,folderId,status:"staging",createdAt:existing?.createdAt ?? Date.now()};
  await db.putBatch({...batch});
  await db.putBatch({id:`${batchId}:root`,kind:"archive-manifest",batchId,name:root.name,blob:new Blob([root],{type:root.type})});
  for(const file of files)if(file.name.endsWith(".json") && file.size<=LOCAL_ENTRY_BYTES)await db.putBatch({id:`${batchId}:manifest:${file.name}`,kind:"archive-manifest",batchId,name:file.name,blob:new Blob([file],{type:file.type})});
  const findFile=async(name:string)=>byName.get(name) ?? (await db.batchRecord<{blob:Blob}>(`${batchId}:manifest:${name}`))?.blob;
  const seen=new Set<string>(), paths=new Set<string>(); let number=0;
  async function* walk(manifest:Manifest,depth=0):AsyncGenerator<Volume> {
    if (depth>12 || manifest.archiveId!==main.archiveId || manifest.snapshotAt!==main.snapshotAt) throw new Error("ARCHIVE_MANIFEST_INVALID");
    if (manifest.volumes) {for (const volume of manifest.volumes) yield volume;return;}
    for (const ref of manifest.chunks ?? []) {
      signal?.throwIfAborted();
      if (seen.has(ref.name) || !validName(ref.name) || ref.bytes>LOCAL_ENTRY_BYTES) throw new Error("ARCHIVE_MANIFEST_INVALID");
      seen.add(ref.name); const file=await findFile(ref.name);
      if (!file || file.size!==ref.bytes) throw new Error("ARCHIVE_MISSING_FILE");
      const bytes=new Uint8Array(await file.arrayBuffer());
      if (await archiveHash(bytes)!==ref.sha256) throw new Error("ARCHIVE_HASH_MISMATCH");
      yield* walk(parseManifest(bytes),depth+1);
    }
  }
  for await (const volume of walk(main)) {
    signal?.throwIfAborted();
    if (volume.volume!==++number || seen.has(volume.name) || !validName(volume.name)) throw new Error("ARCHIVE_VOLUME_ORDER");
    seen.add(volume.name);
    let file:Blob | undefined=byName.get(volume.name);
    const stored=await db.batchRecord<{sha256:string;paths:string[];verified:boolean;manifest:unknown}>(`${batchId}:volume:${volume.volume}`);
    if(stored && stored.sha256!==volume.sha256)throw new Error("ARCHIVE_BATCH_MISMATCH");
    if(stored?.verified) {
      for(const path of stored.paths){if(paths.has(path))throw new Error("ARCHIVE_DUPLICATE_ENTRY");paths.add(path);}
      continue;
    }
    if(!file && stored) {
      // A rescued unfinished import carries individual entries. Reconstruct a
      // volume and verify its original hash before trusting its progress marker.
      let zip=new StoreZip();
      for(const path of stored.paths){const item=await db.batchRecord<StagedRecord>(stageId(batchId,path));if(!item)throw new Error("ARCHIVE_MISSING_FILE");zip.add(path,new Uint8Array(await item.blob.arrayBuffer()));}
      zip.add("manifest.json",json(stored.manifest));file=zip.blob(true);zip=new StoreZip();
    }
    if (!file) throw new Error("ARCHIVE_MISSING_FILE");
    const result=await readLocalVolume(file,{archiveId:main.archiveId,...volume});
    try {
    for (const [path,bytes] of result.entries) {
      if (paths.has(path)) throw new Error("ARCHIVE_DUPLICATE_ENTRY"); paths.add(path);
      const id=stageId(batchId,path);
      await db.putBatch({id,kind:"staged",batchId,path,blob:new Blob([bytes])});
    }
    await db.putBatch({id:`${batchId}:volume:${volume.volume}`,kind:"archive-volume",batchId,...volume,verified:true,paths:[...result.entries.keys()],manifest:result.manifest});
    }finally{result.release();}
  }
  if (!number) throw new Error("ARCHIVE_MISSING_FILE");
  // Content/schema and attachment authenticity are checked after all volumes
  // are staged, allowing a document and its attachments to span any volumes.
  const historyCounts=new Map<number,number>();
  for await (const stage of staged(db,batchId)) {
    signal?.throwIfAborted(); if (!stage.path.endsWith(".json")) continue;
    const record=await parseRecord(stage);
    if (record.kind==="documents" && (Number(record.key)!==record.data.noteId || !Number.isSafeInteger(record.data.noteId) || Number(record.data.noteId)<=0)) throw new Error("ARCHIVE_RECORD_INVALID");
    if(record.kind!=="documents" && record.kind!=="batches" && record.data.id!==record.key)throw new Error("ARCHIVE_RECORD_INVALID");
    if(record.kind==="versions"){const count=(historyCounts.get(Number(record.data.noteId)) ?? 0)+1;historyCounts.set(Number(record.data.noteId),count);if(count>50 || !Number.isSafeInteger(record.data.createdAt))throw new Error("ARCHIVE_HISTORY_INVALID");}
    if (record.kind==="attachments") {
      const data=record.data, blob=record.blobPath && await db.batchRecord<StagedRecord>(stageId(batchId,record.blobPath));
      if (typeof data.id!=="string" || !/^local-[a-zA-Z0-9_-]+$/.test(data.id) || typeof data.fileName!=="string" || !data.fileName || data.fileName.length>255 || /[\p{Cc}\\/]/u.test(data.fileName) || !blob || !Object.hasOwn(MIME_EXTENSIONS,String(data.mime)) || data.size!==blob.blob.size ) throw new Error("ARCHIVE_ATTACHMENT_INVALID");
      const bytes=new Uint8Array(await blob.blob.arrayBuffer());try{if(!isMagicValid(String(data.mime),bytes))throw new Error("ARCHIVE_ATTACHMENT_INVALID");}finally{releaseBinaryBuffer(bytes.buffer);}
    }
    if (["documents","versions","preparations","recovery"].includes(record.kind)) {
      const data=record.data, schema=Number(record.kind==="recovery"?data.contentSchemaVersion ?? 15:data.contentSchemaVersion);
      if(!Number.isSafeInteger(schema))throw new Error("ARCHIVE_SCHEMA_INVALID");
      const derived=validateAndDeriveContent(data.content,schema);
      for (const id of derived.attachmentIds) {
        const info=await db.batchRecord<StagedRecord>(stageId(batchId,`data/attachments/${id}.json`));
        if (!info) throw new Error("ARCHIVE_ATTACHMENT_MISSING");
        const attachment=await parseRecord(info);
        if (record.kind!=="preparations" && attachment.data.noteId!==data.noteId || record.kind==="preparations" && attachment.data.preparationId!==data.id) throw new Error("ARCHIVE_ATTACHMENT_OWNER");
        const verify=(node:ContentNode)=>{if(node.attrs?.attachmentId===id){if(["image","inlineImage"].includes(node.type ?? "")){if(!String(attachment.data.mime).startsWith("image/"))throw new Error("ARCHIVE_ATTACHMENT_INVALID");}else if(node.attrs.fileName!==attachment.data.fileName || node.attrs.size!==attachment.data.size || node.attrs.mime!==attachment.data.mime)throw new Error("ARCHIVE_ATTACHMENT_INVALID");}node.content?.forEach(verify);};verify(data.content as ContentNode);
      }
    }
  }
  batch.status="validated"; await db.putBatch({...batch}); return batch;
}
function parseManifest(bytes:Uint8Array):Manifest {
  const value=JSON.parse(decoder.decode(bytes)) as Manifest;
  if (value.backupFormatVersion!==1 || !validId(value.archiveId) || value.complete!==true || !Number.isSafeInteger(value.snapshotAt) || Boolean(value.volumes)===Boolean(value.chunks)) throw new Error("ARCHIVE_MANIFEST_INVALID");
  const items=value.volumes ?? value.chunks!;
  if (!Array.isArray(items) || !items.length || items.length>256 || items.some(item=>!validName(item.name) || !Number.isSafeInteger(item.bytes) || item.bytes<0 || !/^[a-f0-9]{64}$/.test(item.sha256))) throw new Error("ARCHIVE_MANIFEST_INVALID");
  return value;
}
export async function parseRecord(stage:StagedRecord):Promise<RecordValue> {
  const item=JSON.parse(await stage.blob.text()) as RecordValue;
  if (!names.includes(item.kind as typeof names[number]) || !validId(String(item.key)) || !item.data || stage.path!==`data/${item.kind}/${item.key}.json`) throw new Error("ARCHIVE_RECORD_INVALID");
  if (item.blobPath && item.blobPath!==`data/${item.kind}/${item.key}.bin`) throw new Error("ARCHIVE_RECORD_INVALID");
  return item;
}
export const stageId=(batch:string,path:string)=>`${batch}:${path}`;
export async function* staged(db:LocalDatabase,batchId:string) {
  for await (const row of db.scan<StagedRecord>("batches")) if (row.kind==="staged" && row.batchId===batchId) yield row;
}
