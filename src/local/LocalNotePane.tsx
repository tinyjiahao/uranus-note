import { useEffect, useState, useSyncExternalStore } from "react";
import { MoreHorizontal, History, Save, ArrowLeft, Star, Pin, Laptop } from "lucide-react";
import type { FolderDto, NoteDetail, ContentNode } from "../../shared/dto";
import { NoteEditor } from "../components/editor/NoteEditor";
import { NavigationButtons } from "../components/NavigationButtons";
import { t, useLocale } from "../state/locale";
import { localDatabase, openLocal, type LocalController } from "./runtime";
import type { LocalSaveStatus } from "./saveQueue";
import { validateAndDeriveContent } from "../../shared/content";
import type { LocalVersion } from "./database";
function localStatusText(status:LocalSaveStatus) {
  const local=t(status.local==="saving"?"正在保存到本机…":status.local==="failed"?"本地保存失败":"已保存到本机");
  return status.local!=="saved" || status.metadata==="synced"?local:status.metadata==="failed"?`${local} · ${t("同步失败")}`:`${local} · ${t("待同步")}`;
}
export function LocalNotePane({note,userId,folders,onMenu,onBack,onMetadata}:{note:NoteDetail;userId:string;folders:FolderDto[];onMenu:(anchor:HTMLElement)=>void;onBack:()=>void;onMetadata:(patch:{pinned?:boolean;starred?:boolean;folder_id?:number})=>Promise<void>}) {
  useLocale();const [controller,setController]=useState<LocalController>();const [error,setError]=useState("");const [epoch,setEpoch]=useState(0);
  useEffect(()=>{let active=true;void openLocal(note).then(value=>{if(active)setController(value);},failure=>{if(active)setError(failure.message);});return()=>{active=false;};},[note.id,epoch]);
  useEffect(()=>{const resume=()=>setEpoch(value=>value+1);window.addEventListener("uranus-local-resume",resume);return()=>window.removeEventListener("uranus-local-resume",resume);},[]);
  if(error)return <div className="empty-editor" role="alert">{t(error)}<button onClick={()=>{setError("");setEpoch(value=>value+1);}}>{t("重试")}</button></div>;
  if(!controller)return <div className="empty-editor">{t("正在读取本机内容…")}</div>;
  return <LocalEditor key={`${note.id}-${epoch}`} {...{controller,note,userId,folders,onMenu,onBack,onMetadata}} />;
}
function LocalEditor({controller,note,userId,folders,onMenu,onBack,onMetadata}:{controller:LocalController;note:NoteDetail;userId:string;folders:FolderDto[];onMenu:(anchor:HTMLElement)=>void;onBack:()=>void;onMetadata:(patch:{pinned?:boolean;starred?:boolean;folder_id?:number})=>Promise<void>}) {
  useSyncExternalStore(controller.subscribe,controller.snapshot);
  const [titleHost,setTitleHost]=useState<HTMLDivElement | null>(null),[modeHost,setModeHost]=useState<HTMLSpanElement | null>(null);
  const [versions,setVersions]=useState<LocalVersion[] | null>(null),[version,setVersion]=useState<LocalVersion>(),[epoch,setEpoch]=useState(0),[message,setMessage]=useState("");
  const document=controller.document, readOnly=!controller.queue || !!note.deletedAt || controller.blocked, failed=controller.status.local==="failed" || controller.status.metadata==="failed";
  const run=async(action:()=>Promise<unknown>)=>{try{await action();setMessage("");}catch(error){setMessage(t((error as Error).message));}};
  const flush=async()=>{await controller.flush();};
  useEffect(()=>{const handler=(event:KeyboardEvent)=>{if((event.ctrlKey || event.metaKey)&&event.key.toLowerCase()==="s"&&!event.isComposing){event.preventDefault();void run(flush);}};window.addEventListener("keydown",handler);return()=>window.removeEventListener("keydown",handler);},[controller]);
  useEffect(()=>{const open=()=>void run(async()=>setVersions(await localDatabase.history(note.id)));window.addEventListener("uranus-local-history",open);return()=>window.removeEventListener("uranus-local-history",open);},[note.id]);
  const detail=document ? {...note,content:document.content,contentSchemaVersion:document.contentSchemaVersion as NoteDetail["contentSchemaVersion"]} : undefined;
  return <>
    <header className="editor-meta"><NavigationButtons /><button aria-label={t("返回笔记列表")} onClick={()=>void run(async()=>{await controller.persist();onBack();})}><ArrowLeft /></button>
      <div className="note-identity"><div className="note-title-host" ref={setTitleHost} />{!document && <strong>{note.title || t("未命名笔记")}</strong>}
        <span className="local-note-meta"><span className="local-only-icon" role="img" aria-label={t("正文仅存此浏览器")} title={t("正文仅存此浏览器")}><Laptop /></span>{document && <span className="local-save-state"><span role="status" className={`save-state${failed?" status-error":""}`}>{localStatusText(controller.status)}</span>{failed && <button className="local-save-retry" disabled={readOnly} title={t("保存 / 重试")} onClick={()=>void run(flush)}><Save />{t("重试")}</button>}</span>}</span></div>
      <span ref={setModeHost} />
      <button title={t("置顶")} onClick={()=>void run(()=>onMetadata({pinned:!controller.metadata.pinned}))}><Pin /></button>
      <button title={t("星标")} onClick={()=>void run(()=>onMetadata({starred:!controller.metadata.starred}))}><Star /></button>
      <select className="folder-select" aria-label={t("移动到文件夹")} value={controller.metadata.folderId} disabled={!!note.deletedAt} onChange={event=>void run(()=>onMetadata({folder_id:Number(event.target.value)}))}>{folders.filter(item=>item.storage==="local").map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select>
      <button title={t("版本历史")} disabled={!document} onClick={()=>void run(async()=>setVersions(await localDatabase.history(note.id)))}><History /></button>
      <button aria-label={t("笔记更多")} onClick={event=>onMenu(event.currentTarget)}><MoreHorizontal /></button>
    </header>
    {controller.titleMismatch && <div className="draft-banner" role="status">{t("云端标题与此浏览器的标题不同。已保留本机正文；下次实际修改标题时再同步。")}</div>}
    {(message || controller.error) && <div className="draft-banner" role="alert">{message || t(controller.error)}{controller.error.includes("BUSY") || controller.error.includes("LEASE") ? <button onClick={()=>void run(async()=>{if(confirm(t("接管此笔记的编辑权？另一个标签页将变为只读。"))){await openLocal(note,true);window.dispatchEvent(new Event("uranus-local-resume"));}})}>{t("接管编辑")}</button>:null}</div>}
    {!document ? <div className="empty-editor"><p>{t("此浏览器没有该笔记的本机内容。内容可能保存在其他浏览器或设备，也可能已被清除。")}</p></div> : detail && <NoteEditor key={epoch} note={detail} readingUserId={userId} titleHost={titleHost} modeHost={modeHost} readOnlyBecauseDeleted={!!note.deletedAt} validationReadOnly={readOnly} onChange={content=>controller.enqueue(content)} onFlush={flush} onPersistLocal={()=>controller.persist()} />}
    {versions && <aside className="version-panel"><header><strong>{t("本机历史（最多 50 份）")}</strong><button onClick={()=>{setVersions(null);setVersion(undefined);}}>{t("关闭")}</button></header><button disabled={readOnly} onClick={()=>void run(async()=>{await controller.persist();await localDatabase.snapshot(controller.lease!,crypto.randomUUID(),true);setVersions(await localDatabase.history(note.id));})}>{t("标记版本")}</button>
      {version && detail ? <><button onClick={()=>setVersion(undefined)}>{t("返回")}</button><NoteEditor key={version.id} note={{...detail,content:version.content}} readOnlyBecauseDeleted onChange={()=>{}} onFlush={async()=>{}} /><button disabled={readOnly} onClick={()=>void run(async()=>{if(!confirm(t("恢复此版本？当前正文会先保存为历史版本。")))return;await controller.persist();await localDatabase.restore(controller.lease!,version.id,crypto.randomUUID(),controller.document!.localRevision);await controller.close();await controller.open();setEpoch(value=>value+1);setVersions(await localDatabase.history(note.id));setVersion(undefined);})}>{t("恢复此版本")}</button></> : versions.map(item=><button key={item.id} onClick={()=>setVersion(item)}>{item.title || t("未命名笔记")} · {new Date(item.createdAt).toLocaleString()}</button>)}
    </aside>}
  </>;
}
