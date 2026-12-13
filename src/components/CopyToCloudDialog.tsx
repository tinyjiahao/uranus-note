import { useEffect, useRef, useState } from "react";
import type { FolderDto, NoteListItem } from "../../shared/dto";
import { t, useLocale } from "../state/locale";
import { beginActiveCopy, copyInProgress, type CopyProgress, type CopyResult, type PreparedCopy } from "../local/copyToRemote";
import { copyToCloud, previewCopy } from "../local/copyToCloud";

// plan_v14 §4: the one place where a local body may leave this browser. Nothing is sent before the
// checkbox is ticked and "上传并复制" pressed; the flow itself lives in copyToRemote.ts.

const targetKey = (userId: string) => `uranus.copyToCloud.target.${userId}`;
/** The cloud notebook used last in this browser, else the default one, else the first one there is. */
function defaultTarget(folders: FolderDto[], userId: string): number | undefined {
  let remembered: string | null = null;
  try { remembered = localStorage.getItem(targetKey(userId)); } catch { /* optional preference */ }
  const last = Number(remembered);
  return folders.find(folder => folder.id === last)?.id ?? folders.find(folder => folder.systemKey === "default")?.id ?? folders[0]?.id;
}
const size = (bytes: number) => bytes < 1000 ? `${bytes} B` : bytes < 1_000_000 ? `${Math.round(bytes / 1000)} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`;
const stepText = (step: CopyProgress["step"]) => step === "prepare" ? t("正在读取本机内容…") : step === "create" ? t("正在创建副本…") : step === "upload" ? t("正在上传附件…") : step === "write" ? t("正在写入正文…") : "";
const identityLost = () => t("账号已切换或会话已失效，复制已停止，未清理副本。请切回原账号后，删除标题以“复制未完成：”开头的笔记。");

/** One sentence that matches what the server was left with (plan_v14 §6.4); never more optimism than that. */
function outcomeText(result: CopyResult, target: string): string {
  if (result.status === "done") return result.missed.length ? t("已复制，{0} 个附件未能复制", result.missed.length) : t("已复制到「{0}」", target);
  if (result.status === "cancelled") return {
    none: t("已取消复制，没有上传任何内容。"),
    trashed: t("已取消复制，不完整副本已移到最近删除。"),
    left: t("已取消复制，但未能确认清理结果。请在目标笔记本中删除标题以“复制未完成：”开头的笔记。"),
    unknown: t("已取消复制，但未能确认清理结果。请在目标笔记本中删除标题以“复制未完成：”开头的笔记。"),
    kept: t("已取消复制。副本已被其他标签页或设备修改，未删除。"),
    identity: identityLost(),
  }[result.cleanup];
  if (result.cleanup === "identity") return identityLost();
  if (result.step === "prepare") return t("无法开始复制：{0}", result.reason);
  if (result.step === "create") return result.cleanup === "none" ? t("创建副本失败，服务器上没有留下笔记。") : t("创建副本失败，重试后仍无法确认结果。服务器上可能留下一篇标题以“复制未完成：”开头的笔记，请在目标笔记本中检查并删除。");
  return {
    trashed: t("正文未能写入，不完整副本已移到最近删除。"),
    left: t("正文未能写入，且未能自动清理。请在目标笔记本中删除标题以“复制未完成：”开头的笔记。"),
    unknown: t("写入正文的结果无法确认，这篇笔记未被删除。它可能是完整副本，也可能标题以“复制未完成：”开头，请在目标笔记本中核对。"),
    kept: t("副本已被其他标签页或设备修改，未覆盖也未删除。请在目标笔记本中核对。"),
  }[result.cleanup as "trashed" | "left" | "unknown" | "kept"];
}

export function CopyToCloudDialog({ note, userId, folders, close, open, copied }: {
  note: NoteListItem; userId: string; folders: FolderDto[];
  close: () => void;
  /** Closes the dialog and shows the new cloud note. */
  open: (noteId: number) => void;
  /** Called after the task ended: lists and notebook counts may have changed.
   * It must be synchronous so the result is shown without waiting for a refetch. */
  copied: () => void;
}) {
  useLocale();
  const cloud = folders.filter(folder => folder.storage === "remote");
  const [preview, setPreview] = useState<{ prepared: PreparedCopy } | { error: string }>();
  const [chosen, setChosen] = useState<number | undefined>();
  const [accepted, setAccepted] = useState(false);
  const [run, setRun] = useState<{ progress: CopyProgress; cleaning: boolean }>();
  const [result, setResult] = useState<CopyResult>();
  const [confirmCancel, setConfirmCancel] = useState(false);
  const task = useRef<AbortController | undefined>(undefined);
  const target = cloud.some(folder => folder.id === chosen) ? chosen : defaultTarget(cloud, userId);
  const prepared = preview && "prepared" in preview ? preview.prepared : undefined;
  useEffect(() => {
    let active = true;
    previewCopy(note.id).then(value => { if (active) setPreview({ prepared: value }); }, (error: Error) => { if (active) setPreview({ error: t(error.message) }); });
    return () => { active = false; };
  }, [note.id]);
  // Closing or reloading the page mid-copy cannot clean up, so the browser asks first.
  const running = run !== undefined;
  useEffect(() => {
    if (!running) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [running]);
  // The dialog is gone (the screen locks when the account changes): nothing may keep running unnoticed.
  useEffect(() => () => { task.current?.abort(); }, []);

  const start = async () => {
    if (!prepared || target === undefined) return;
    if (copyInProgress()) { setPreview({ error: t("已有一个复制正在进行，请等它结束") }); return; }
    const controller = new AbortController();
    task.current = controller;
    const finished = copyToCloud(note.id, target, controller.signal, progress => setRun(current => current && { ...current, progress }));
    const finish = beginActiveCopy({ abort: () => controller.abort(), finished });
    try { localStorage.setItem(targetKey(userId), String(target)); } catch { /* optional preference */ }
    setRun({ progress: { step: "prepare", uploadedBytes: 0, totalBytes: prepared.totalBytes, currentFile: null, failedCount: 0 }, cleaning: false });
    const outcome = await finished;
    finish(); task.current = undefined;
    setResult(outcome); setRun(undefined);
    copied();
  };
  const cancel = () => { setConfirmCancel(false); setRun(current => current && { ...current, cleaning: true }); task.current?.abort(); };
  const idle = !running && !result;
  // Only a running task holds the dialog open: it cannot be closed by accident while it still has to clean up.
  const dismissable = !running;
  const targetName = cloud.find(folder => folder.id === target)?.name ?? "";
  const canStart = idle && !!prepared && accepted && target !== undefined;
  return <div className="link-dialog-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && dismissable) close(); }}>
    <div className="link-dialog folder-dialog copy-dialog" role="dialog" aria-modal="true" aria-labelledby="copy-dialog-title" onKeyDown={event => { if (event.nativeEvent.isComposing) return; if (event.key === "Escape" && dismissable) { event.preventDefault(); close(); } }}>
      <h2 id="copy-dialog-title">{t("将笔记复制为云端笔记")}</h2>
      {/* The title as this browser's body carries it: the server's copy of the title can lag behind by a pending sync. */}
      {prepared && <p className="folder-dialog-meta copy-dialog-source">{prepared.title || t("未命名笔记")}</p>}
      {idle && (!preview ? <p className="copy-dialog-notice" role="status">{t("正在读取本机内容…")}</p>
        : prepared ? <>
          <label>{t("目标笔记本")}<select autoFocus value={target ?? ""} onChange={event => setChosen(Number(event.target.value))}>
            {target === undefined && <option value="">{t("没有可用的云端笔记本")}</option>}
            {cloud.map(folder => <option key={folder.id} value={folder.id}>{folder.name}</option>)}
          </select></label>
          <p className="folder-dialog-meta">{t("正文 {0} 字符", prepared.charCount)} · {prepared.items.length ? t("附件 {0} 个，共 {1}", prepared.items.length, size(prepared.totalBytes)) : t("无附件")}</p>
        </> : <p className="folder-dialog-error" role="alert">{t("无法开始复制：{0}", "error" in preview ? preview.error : "")}</p>)}
      {idle && prepared && <>
        <p className="copy-dialog-notice">{t("复制后，正文和附件会上传并保存在服务器，不再只存于此浏览器，副本可以被全文搜索。原笔记不受影响。")}</p>
        {prepared.items.length > 0 && <p className="copy-dialog-notice">{t("附件上传失败不会影响复制，副本中会在对应位置留下“附件未复制”的标记。")}</p>}
        <label className="local-consent"><input type="checkbox" checked={accepted} onChange={event => setAccepted(event.target.checked)} />{t("我知悉正文和附件将上传到服务器")}</label>
        <p className="folder-dialog-meta">{t("历史版本、星标和置顶不会复制。")}</p>
      </>}
      {running && <div className="copy-dialog-progress" role="status">
        <p>{run.cleaning ? t("正在清理不完整副本…") : stepText(run.progress.step)}</p>
        {run.progress.totalBytes > 0 && <progress max={run.progress.totalBytes} value={run.progress.uploadedBytes} aria-label={t("已上传 {0} / {1}", size(run.progress.uploadedBytes), size(run.progress.totalBytes))} />}
        {run.progress.totalBytes > 0 && <p className="folder-dialog-meta">{t("已上传 {0} / {1}", size(run.progress.uploadedBytes), size(run.progress.totalBytes))}</p>}
        {run.progress.currentFile && <p className="folder-dialog-meta">{run.progress.currentFile}</p>}
        {run.progress.failedCount > 0 && <p>{t("{0} 个附件未能复制", run.progress.failedCount)}</p>}
      </div>}
      {running && !run.cleaning && (confirmCancel ? <>
          <p className="folder-dialog-warning" role="alert">{t("将停止复制，并删除已创建的不完整副本")}</p>
          <div><button type="button" autoFocus onClick={() => setConfirmCancel(false)}>{t("继续复制")}</button><button type="button" className="danger" onClick={cancel}>{t("取消复制")}</button></div>
        </> : <div><button type="button" onClick={() => setConfirmCancel(true)}>{t("取消复制")}</button></div>)}
      {result && <>
        <p className="copy-dialog-outcome" role={result.status === "done" ? "status" : "alert"}>{outcomeText(result, targetName)}</p>
        {result.status === "done" && result.missed.length > 0 && <div className="copy-dialog-missed">
          <ul>{result.missed.map((missed, index) => <li key={index}>{missed.name ?? t(missed.kind === "image" ? "图片" : "文件")}</li>)}</ul>
          <p className="folder-dialog-meta">{t("可在副本中重新上传这些文件")}</p>
        </div>}
        {result.status === "failed" && result.step !== "prepare" && result.reason && <p className="folder-dialog-meta">{t("原因：{0}", result.reason)}</p>}
        <div className="folder-dialog-actions">
          {result.status === "done" && <button type="button" onClick={() => { close(); open(result.noteId); }}>{t("打开副本")}</button>}
          {result.status === "done" ? <button type="button" className="primary" autoFocus onClick={close}>{t("完成")}</button>
            : result.status === "failed" && result.step !== "prepare" && result.cleanup !== "identity" ? <>
              <button type="button" onClick={close}>{t("关闭")}</button>
              <button type="button" className="primary" autoFocus onClick={() => setResult(undefined)}>{t("重试")}</button>
            </> : <button type="button" className="primary" autoFocus onClick={close}>{t("关闭")}</button>}
        </div>
      </>}
      {idle && <div className="folder-dialog-actions">
        <button type="button" autoFocus={!!preview && !prepared} onClick={close}>{t("取消")}</button>
        <button type="button" className="primary" disabled={!canStart} onClick={() => void start()}>{t("上传并复制")}</button>
      </div>}
    </div>
  </div>;
}
