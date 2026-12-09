import { localAccountUsage } from "./stats";
import { emergencyArchive } from "./emergency";
import { useEffect, useRef, useState } from "react";
import type { FolderDto } from "../../shared/dto";
import { localDatabase, releaseLocalControllers, pendingRecovery, createLocal, controllers, retryRecovery, notifyLocalChange } from "./runtime";
import { exportLocalArchive, stageLocalArchive, type ArchiveFile, type RestoreBatch } from "./archive";
import { resumeLocalRestore } from "./restore";
import { createLocalNoteMetadata, getNoteMetadata, getSession, uuidv7 } from "../api/client";
import { identity, identityTabId, onIdentityChange } from "../state/identity";
import { t, useLocale } from "../state/locale";
import type { LocalDocument, Preparation, SnapshotLock, Recovery } from "./database";
import { reconcileDeletion, retryDeletion, cancelRejectedDeletion } from "./deletion";
export function LocalDataPanel({folders,close,noteId}:{folders:FolderDto[];close:()=>void;noteId?:number | undefined}) {
  useLocale();const [rows,setRows]=useState<Array<{noteId:number;title:string;updatedAt:number}>>([]),[preps,setPreps]=useState<Preparation[]>([]),[batches,setBatches]=useState<Array<Record<string,unknown>>>([]);
  const [message,setMessage]=useState(""),[busy,setBusy]=useState(false),[estimate,setEstimate]=useState<StorageEstimate>(),[persistent,setPersistent]=useState(false),[current,setCurrent]=useState<(ArchiveFile & {url:string}) | null>(null);
  const [recoveries,setRecoveries]=useState<Recovery[]>([]);
  const [folderId,setFolderId]=useState(folders.find(item=>item.storage==="local")?.id ?? 0);
  const iterator=useRef<AsyncGenerator<ArchiveFile> | null>(null), lock=useRef<SnapshotLock | null>(null),cancel=useRef(new AbortController()),url=useRef(""),timer=useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const expected=useRef(identity());
  const emergency=useRef(false);
  const [accountUsage,setAccountUsage]=useState<Awaited<ReturnType<typeof localAccountUsage>>>();
  const importInput=useRef<HTMLInputElement>(null),resumeFiles=useRef<string | undefined>(undefined);
  const authenticated=async()=>{const session=await getSession();if(!session.authenticated || session.user?.id!==expected.current.userId)throw new Error("LOCAL_IDENTITY_LOCKED");};
  const refresh=async()=>{
    const db=localDatabase.scoped();await authenticated();const documents=[];for await(const item of db.scan<LocalDocument>("documents"))documents.push({noteId:item.noteId,title:item.title,updatedAt:item.updatedAt});setRows(documents);
    const recovery=[];for await(const item of db.scan<Recovery>("recovery"))recovery.push(item);setRecoveries(recovery);
    const preparations=[];for await(const item of db.scan<Preparation>("preparations"))if(!item.noteId)preparations.push(item);setPreps(preparations);
    const progress=[];for await(const item of db.scan<Record<string,unknown>>("batches"))if((item.kind==="restore" || item.kind==="deletion") && item.status!=="cancelled")progress.push(item);setBatches(progress);
    setEstimate(await navigator.storage?.estimate?.());setPersistent(await navigator.storage?.persisted?.() ?? false);setAccountUsage(await localAccountUsage());
  };
  const stop=async()=>{cancel.current.abort();clearInterval(timer.current);if(url.current)URL.revokeObjectURL(url.current);url.current="";setCurrent(null);await iterator.current?.return(undefined);iterator.current=null;if(lock.current)await localDatabase.unlockSnapshot(lock.current).catch(()=>{});lock.current=null;window.dispatchEvent(new Event("uranus-local-resume"));};
  useEffect(()=>{void refresh().catch(error=>setMessage(error.message));const unsubscribe=onIdentityChange(()=>{void stop();close();});return()=>{unsubscribe();void stop();};},[]);
  const run=async(action:()=>Promise<unknown>)=>{setBusy(true);setMessage("");try{await action();}catch(error){setMessage(t((error as Error).message));}finally{setBusy(false);}};
  const next=async()=>{
    if(url.current)URL.revokeObjectURL(url.current);setCurrent(null);url.current="";
    const result=await iterator.current?.next();if(!result || result.done){await stop();setMessage(t(emergency.current?"已生成紧急导出，不含历史。请检查缺失附件清单；此文件不属于完整归档。":"归档文件已生成。请同时保管全部分卷和最终清单；浏览器下载不代表文件已可靠落盘。"));return;}
    url.current=URL.createObjectURL(result.value.blob);setCurrent({...result.value,url:url.current});
  };
  const start=async()=>{
    emergency.current=false;await authenticated();await releaseLocalControllers();setMessage(t("完整归档包含已成功落盘的正文、历史、附件及暂存记录；内存抢救缓冲需另行紧急导出。"));cancel.current=new AbortController();lock.current=await localDatabase.lockSnapshot(identityTabId);
    timer.current=setInterval(()=>{if(lock.current)void localDatabase.renewSnapshot(lock.current).catch(error=>{setMessage(error.message);void stop();});},10000);
    iterator.current=exportLocalArchive(localDatabase,lock.current,noteId,cancel.current.signal);await next();
  };
  const restore=async(batchId:string)=>{await resumeLocalRestore(localDatabase,batchId,createLocalNoteMetadata,uuidv7,identityTabId,cancel.current.signal,(done,total)=>setMessage(t("已恢复 {0} / {1}",done,total)));await refresh();window.dispatchEvent(new Event("uranus-local-metadata"));};
  const discard=async(kind:"preparations" | "recovery" | "batches",id:string)=>{
    await authenticated();await releaseLocalControllers();const count=await localDatabase.discardStaging(kind,id);
    if(confirm(t("删除这项本机暂存及关联的 {0} 条记录？已创建的服务端笔记和完成的本机正文不会删除；结果不明的创建可能仍在服务端存在。请先导出备份。",count)))await localDatabase.discardStaging(kind,id,count);
    await refresh();window.dispatchEvent(new Event("uranus-local-resume"));
  };
  return <div className="link-dialog-backdrop"><section className="link-dialog local-data-panel" role="dialog" aria-modal="true" aria-label={t("本机数据")}>
    <header><h2>{t("本机数据")}</h2><button onClick={()=>void stop().then(close)}>{t("关闭")}</button></header>
    <p>{t("正文和附件仅保存在此浏览器。导出的归档包含敏感内容，请妥善保管。退出账号和清理缓存不会删除这里的数据。")}</p>
    {accountUsage && <p>{t("当前账号：{0} 篇正文、{1} 个附件、{2} 份历史；内容与暂存约 {3} MB（不含数据库开销）。",accountUsage.documents,accountUsage.attachments,accountUsage.versions,(accountUsage.bytes/1000000).toFixed(1))}</p>}
    <p>{t("浏览器用量")}：{((estimate?.usage ?? 0)/1000000).toFixed(1)} MB / {((estimate?.quota ?? 0)/1000000).toFixed(1)} MB · {persistent?t("已获得持久存储"):t("未获得持久存储")}</p>
    {estimate?.quota!==undefined && estimate.quota-(estimate.usage ?? 0)<50000000 && <p role="alert">{t("估算可用空间不足 50 MB，请及时备份。估算不保证后续写入成功。")}</p>}
    <button disabled={busy} onClick={()=>void run(async()=>setPersistent(await navigator.storage?.persist?.() ?? false))}>{t("申请持久存储")}</button>
    <button disabled={busy || !!current} onClick={()=>void run(start)}>{noteId?t("导出这篇笔记的完整归档"):t("导出全部本机数据")}</button>
    {current && <div className="local-archive-download"><strong>{current.name}</strong><span>{(current.blob.size/1000000).toFixed(2)} MB</span><a href={current.url} download={current.name}>{t("下载此文件")}</a><button disabled={busy} onClick={()=>void run(next)}>{current.kind==="complete"?t("结束"):t("已下载，生成下一文件")}</button><button onClick={()=>void stop()}>{t("取消")}</button></div>}
    <hr /><h3>{t("恢复完整归档（创建新笔记）")}</h3><select aria-label={t("恢复到本机笔记本")} value={folderId} onChange={event=>setFolderId(Number(event.target.value))}>{folders.filter(item=>item.storage==="local").map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select>
    <label>{t("选择最终清单、清单片和全部 ZIP 分卷")}<input ref={importInput} type="file" multiple accept=".json,.zip" disabled={busy || !folderId || !!current} onChange={event=>{const files=Array.from(event.target.files ?? []);event.target.value="";void run(async()=>{await authenticated();let root=files.find(file=>file.name.endsWith("-complete.json"));const batchId=resumeFiles.current ?? uuidv7(),existing=await localDatabase.batchRecord<RestoreBatch>(batchId);if(!root && existing){const stored=await localDatabase.batchRecord<{name:string;blob:Blob}>(`${batchId}:root`);if(stored)root=new File([stored.blob],stored.name);}if(!root)throw new Error("ARCHIVE_MISSING_FILE");cancel.current=new AbortController();try{await stageLocalArchive(localDatabase,root,files,existing?.folderId ?? folderId,batchId,cancel.current.signal);resumeFiles.current=undefined;await restore(batchId);}finally{await refresh();}});}} /></label>
    <div className="local-data-list">{rows.filter(row=>!noteId || row.noteId===noteId).map(row=><div key={row.noteId}><strong>{row.title || t("未命名笔记")}</strong><small>{new Date(row.updatedAt).toLocaleString()}</small><button disabled={busy} onClick={()=>void run(async()=>{try{await getNoteMetadata(row.noteId);setMessage(t("服务端记录可访问"));}catch(error){if((error as {status?:number}).status===404)setMessage(t("服务端记录不可访问；本机数据已保留，可导出为新笔记。"));else throw error;}})}>{t("检查服务端状态")}</button><button disabled={busy || !!current} onClick={()=>void run(async()=>{if(!confirm(t("仅删除此浏览器的正文、附件和历史？服务端元数据保留，此操作不可撤销。")))return;await releaseLocalControllers();await localDatabase.deleteBrowserCopy(row.noteId);notifyLocalChange(row.noteId);await refresh();window.dispatchEvent(new Event("uranus-local-resume"));})}>{t("删除浏览器副本")}</button></div>)}</div>
    {preps.map(prep=><p key={prep.id}>{t("未完成创建")}：{prep.payload.title || t("未命名笔记")} <button disabled={busy} onClick={()=>void run(async()=>{await createLocal(prep.payload.folder_id,prep.content,prep.id);await refresh();})}>{t("重试")}</button><button disabled={busy || !!current} onClick={()=>void run(()=>discard("preparations",prep.id))}>{t("删除暂存")}</button></p>)}
    {batches.map(batch=><p key={String(batch.id)}>{batch.kind==="restore"?t("恢复批次"):t("删除任务")} · {t(({staging:"正在暂存",validated:"已校验",restoring:"正在恢复",complete:"已完成",rejected:"未被接受"} as Record<string,string>)[String(batch.status)] ?? "待确认")} <button disabled={busy} onClick={()=>void run(async()=>{if(batch.kind==="restore"){if(batch.status==="staging"){resumeFiles.current=String(batch.id);importInput.current?.click();}else await restore(String(batch.id));}else {const accepted=batch.jobId?batch:await retryDeletion(batch as never);await reconcileDeletion(String("jobId" in accepted?accepted.jobId:accepted.job_id),count=>confirm(t("按已确认的固定删除范围，清理此浏览器的 {0} 篇本机内容？",count)));}await refresh();})}>{t("继续 / 核对")}</button>{batch.rejected===true && <button disabled={busy} onClick={()=>void run(async()=>{await cancelRejectedDeletion(String(batch.id));await refresh();})}>{t("撤销未被接受的删除")}</button>}{batch.kind==="restore" && <button disabled={busy || !!current} onClick={()=>void run(()=>discard("batches",String(batch.id)))}>{t("删除暂存")}</button>}</p>)}
    {recoveries.map(item=><p key={item.id}>{t("锁定前的恢复暂存")} · {new Date(item.createdAt).toLocaleString()} <button disabled={busy} onClick={()=>void run(async()=>{await authenticated();if((await getNoteMetadata(item.noteId)).deletedAt!==null)throw new Error("NOTE_IN_TRASH");await releaseLocalControllers();const lease=await localDatabase.lease(item.noteId,identityTabId);try{if(confirm(t("恢复锁定前的修改？仅在原正文版本未变化时恢复，并先保留保护快照。")))await localDatabase.recover(lease,item.id);}finally{await localDatabase.release(lease);window.dispatchEvent(new Event("uranus-local-resume"));}await refresh();})}>{t("恢复未提交修改")}</button><button disabled={busy || !!current} onClick={()=>void run(()=>discard("recovery",item.id))}>{t("删除暂存")}</button></p>)}
    {[...pendingRecovery().map(item=>item.record),...[...controllers.values()].flatMap(controller=>{const buffer=controller.queue?.getUnsaved();return buffer?[{id:`buffer-${controller.metadata.id}`,content:buffer.content}]:[];})].map(item=><p key={item.id}><button disabled={busy || !!current} onClick={()=>void run(async()=>{await authenticated();cancel.current=new AbortController();emergency.current=true;iterator.current=emergencyArchive(item.content,cancel.current.signal);await next();})}>{t("紧急导出未保存正文及可读取附件（不含历史）")}</button></p>)}
    {pendingRecovery().length>0 && <p role="alert">{t("有锁定前未能落盘的修改。重新关闭页面可能丢失，请先备份或重试抢救。")}<button onClick={()=>void run(async()=>{for(const item of pendingRecovery())await retryRecovery(item.record.id);await refresh();})}>{t("重试抢救")}</button></p>}
    {message && <p role="status">{message}</p>}
  </section></div>;
}
