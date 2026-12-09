import { releaseBinaryBuffer } from "./binary";
import { crc32, StoreZip } from "./zip";
export const LOCAL_VOLUME_BYTES = 50_000_000;
export const LOCAL_VOLUME_ENTRIES = 2000;
export const LOCAL_ENTRY_BYTES = 10_000_000;
const encoder = new TextEncoder(), decoder = new TextDecoder("utf-8", {fatal:true});
export type ArchiveEntry = { path:string; bytes:Uint8Array<ArrayBuffer> };
export type VolumeManifest = { backupFormatVersion:1; archiveId:string; volume:number; entries:Array<{path:string;bytes:number;sha256:string}> };
export const archiveHash = async (data: Uint8Array<ArrayBuffer>) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",data)),value=>value.toString(16).padStart(2,"0")).join("");
const validPath = (path:string) => /^data\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+(?:\.[a-z0-9]+)?$/.test(path);
/** Codec only. The caller owns the account snapshot lock and final archive
 * manifest; yielding a volume does not imply a complete or durable backup. */
export async function* writeLocalVolumes(archiveId:string, entries:AsyncIterable<ArchiveEntry>) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(archiveId)) throw new Error("ARCHIVE_ID_INVALID");
  let zip = new StoreZip(), size=22, volume=1;
  let manifest:VolumeManifest={backupFormatVersion:1,archiveId,volume,entries:[]};
  const names = new Set<string>();
  const finish = async () => {
    const json=encoder.encode(JSON.stringify(manifest));
    zip.add("manifest.json",json);
    const blob=zip.blob(true);
    zip=new StoreZip(); // Release build buffers before allocating the whole-volume hash buffer.
    if (blob.size>LOCAL_VOLUME_BYTES) throw new Error("ARCHIVE_VOLUME_LIMIT");
    const bytes=new Uint8Array(await blob.arrayBuffer());
    try{return {name:`${archiveId}-${String(volume).padStart(6,"0")}.zip`,volume,blob,bytes:blob.size,sha256:await archiveHash(bytes)};}
    finally{releaseBinaryBuffer(bytes.buffer);}
  };
  for await (const entry of entries) {
    if (!validPath(entry.path) || names.has(entry.path) || entry.bytes.length>LOCAL_ENTRY_BYTES) throw new Error("ARCHIVE_ENTRY_INVALID");
    const descriptor={path:entry.path,bytes:entry.bytes.length,sha256:await archiveHash(entry.bytes)};
    const cost=entry.bytes.length+76+2*encoder.encode(entry.path).length;
    const manifestCost=encoder.encode(JSON.stringify({...manifest,entries:[...manifest.entries,descriptor]})).length+76+26;
    if (size+cost+manifestCost>LOCAL_VOLUME_BYTES || manifest.entries.length+2>LOCAL_VOLUME_ENTRIES) {
      yield await finish(); volume++; zip=new StoreZip(); size=22;
      manifest={backupFormatVersion:1,archiveId,volume,entries:[]};
    }
    names.add(entry.path); zip.add(entry.path,entry.bytes); size+=cost; manifest.entries.push(descriptor);
    await new Promise(resolve=>setTimeout(resolve,0));
  }
  if (manifest.entries.length || volume===1) yield await finish();
}
/** Strict ZIP32 store-only reader. Directory and local headers must describe
 * identical, contiguous entries; no extras, comments, hidden gaps or recursion. */
export async function readLocalVolume(blob:Blob, expected:{archiveId:string;volume:number;bytes:number;sha256:string}) {
  if (blob.size>LOCAL_VOLUME_BYTES || blob.size!==expected.bytes || blob.size<22) throw new Error("ARCHIVE_VOLUME_LIMIT");
  const bytes=new Uint8Array(await blob.arrayBuffer()), view=new DataView(bytes.buffer);
  try {
  if (await archiveHash(bytes)!==expected.sha256) throw new Error("ARCHIVE_HASH_MISMATCH");
  const end=bytes.length-22;
  if (view.getUint32(end,true)!==0x06054b50 || view.getUint16(end+4,true) || view.getUint16(end+6,true) || view.getUint16(end+20,true)) throw new Error("ARCHIVE_ZIP_FORMAT");
  const count=view.getUint16(end+10,true), centralSize=view.getUint32(end+12,true), start=view.getUint32(end+16,true);
  if (count<1 || count>LOCAL_VOLUME_ENTRIES || count!==view.getUint16(end+8,true) || start+centralSize!==end) throw new Error("ARCHIVE_ZIP_DIRECTORY");
  const entries=new Map<string,Uint8Array<ArrayBuffer>>(); let at=start, local=0;
  for (let index=0;index<count;index++) {
    if (at+46>end || view.getUint32(at,true)!==0x02014b50 || view.getUint16(at+4,true)!==20 || view.getUint16(at+6,true)!==20 || view.getUint16(at+8,true)!==0x0800 || view.getUint16(at+10,true)!==0) throw new Error("ARCHIVE_ZIP_FORMAT");
    const length=view.getUint32(at+24,true), nameSize=view.getUint16(at+28,true), checksum=view.getUint32(at+16,true);
    if (length>LOCAL_ENTRY_BYTES || view.getUint32(at+20,true)!==length || view.getUint16(at+30,true) || view.getUint16(at+32,true) || view.getUint16(at+34,true) || view.getUint32(at+38,true) || view.getUint32(at+42,true)!==local || at+46+nameSize>end) throw new Error("ARCHIVE_ZIP_DIRECTORY");
    const path=decoder.decode(bytes.subarray(at+46,at+46+nameSize));
    if ((path!=="manifest.json" && !validPath(path)) || entries.has(path)) throw new Error("ARCHIVE_ENTRY_INVALID");
    if (local+30+nameSize+length>start || view.getUint32(local,true)!==0x04034b50 || view.getUint16(local+4,true)!==20 || view.getUint16(local+6,true)!==0x0800 || view.getUint16(local+8,true)!==0 || view.getUint16(local+28,true)!==0 || view.getUint16(local+26,true)!==nameSize || view.getUint32(local+14,true)!==checksum || view.getUint32(local+18,true)!==length || view.getUint32(local+22,true)!==length) throw new Error("ARCHIVE_ZIP_LOCAL_HEADER");
    if (decoder.decode(bytes.subarray(local+30,local+30+nameSize))!==path) throw new Error("ARCHIVE_ZIP_PATH_MISMATCH");
    const data=bytes.subarray(local+30+nameSize,local+30+nameSize+length);
    if (crc32(data)!==checksum) throw new Error("ARCHIVE_CRC_MISMATCH");
    entries.set(path,data); local+=30+nameSize+length; at+=46+nameSize;
  }
  if (local!==start || at!==end || !entries.has("manifest.json")) throw new Error("ARCHIVE_ZIP_DIRECTORY");
  const manifest=JSON.parse(decoder.decode(entries.get("manifest.json"))) as VolumeManifest;
  if (manifest.backupFormatVersion!==1 || manifest.archiveId!==expected.archiveId || manifest.volume!==expected.volume || !Array.isArray(manifest.entries) || manifest.entries.length!==entries.size-1) throw new Error("ARCHIVE_MANIFEST_INVALID");
  const declared=new Set<string>();
  for (const item of manifest.entries) {
    const data=entries.get(item.path);
    if (!validPath(item.path) || declared.has(item.path) || !data || item.bytes!==data.length || await archiveHash(data)!==item.sha256) throw new Error("ARCHIVE_MANIFEST_INVALID");
    declared.add(item.path);
  }
  entries.delete("manifest.json"); return {manifest,entries,release:()=>releaseBinaryBuffer(bytes.buffer)};
  }catch(error){releaseBinaryBuffer(bytes.buffer);throw error;}
}
