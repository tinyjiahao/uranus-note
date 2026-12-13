import { LocalNotePane } from "../local/LocalNotePane";
import { LocalDataPanel } from "../local/LocalDataPanel";
import { createLocal, controllers as localControllers, localDatabase, localMetadata, flushLocalControllers, releaseLocalControllers, persistBeforeNavigation } from "../local/runtime";
import { purgeLocal, emptyLocalAwareTrash, reconcileDeletion } from "../local/deletion";
import { getNoteMetadata, localRemove } from "../api/client";
import { parseMarkdownPaste } from "../components/editor/markdownPaste";
import { localImportMarkdown } from "../local/import";
import { useLocalSummary } from "../local/summaries";
import { markdownToContent } from "../../shared/markdown";
import { projectLocalTitle } from "../../shared/localNotes";
import { NavigationButtons, useAppNavigation } from "../components/NavigationButtons";
import { cacheBaselineUnsafe, acceptCacheBaseline, installCacheNotifications } from "../state/noteCache";
import { t, useLocale } from "../state/locale";
import { supportsSchema } from "../../shared/schemaVersion";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw, History, ChevronDown, ChevronLeft, FilePlus2, FileUp, Folder, FolderPlus, Laptop, LayoutPanelLeft, List, LogOut, Moon, MoreHorizontal, PanelLeftClose, Pin, Search, Settings as SettingsIcon, Star, Sun, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";
import type { NoteDetail, NoteListItem } from "../../shared/dto";
import { SaveSignals } from "../state/saveSignals";
import { SaveFeedback } from "../components/SaveFeedback";
import { toMarkdown, safeFileName } from "../../shared/markdownExport";
import { ExportPopup } from "../components/ExportPopup";
import { NoteInfo } from "../components/NoteInfo";
import { FolderDialog, type FolderDialogState } from "../components/FolderDialog";
import { CopyToCloudDialog } from "../components/CopyToCloudDialog";
import { copyInProgress, settleActiveCopy } from "../local/copyToRemote";
import { AccountSwitcher } from "../components/AccountSwitcher";
import { getSession, login, switchAccount } from "../api/client";
import { Popup, closePopups, pointAnchor, type PopupAnchor } from "../components/Popup";
import { patchNote, type NotePatch } from "../api/client";
import { createFolder, createNote, createNoteWithContent, deleteFolder, emptyTrash, getNote, hardDeleteNote, importMarkdown, listFolders, listNotes, logout, removeNote, renameFolder, restoreNote, type ApiClientError, type NoteFilters } from "../api/client";
import { clearDrafts, deleteDraftIfSequence, getDraft, markDraftBaselineUntrusted, type Draft } from "../state/drafts";
import { NoteSaveQueue } from "../state/saveQueue";
import { activateIdentity, notifyAccountChange } from "../state/identity";
import { noteTime, useUiStore } from "../state/ui";
import { Settings, SortControls } from "../components/Settings";
import { NoteEditor } from "../components/editor/NoteEditor";
import { VersionPanel } from "../components/VersionPanel";
import { validateAndDeriveContent } from "../../shared/content";
import { getMaintenanceJob, retryMaintenanceJob } from "../api/client";
import { markNoteOpened, readReadingHistory } from "../state/readingHistory";

type Scope = { kind: "none" | "all" | "starred" | "trash" | "folder" | "recent"; folderId?: number };

// Keep transient cache reads separate from save status and editor rendering.
// Fast network validations need no flashing banner; slow previews stay explicitly read-only.
function CacheReadStatus({ checking, failed }: { checking: boolean; failed: boolean }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!checking) return;
    const timer = window.setTimeout(() => setSlow(true), 300);
    return () => window.clearTimeout(timer);
  }, [checking]);
  if (!failed && !(checking && slow)) return null;
  const message = t(failed ? "本地副本，暂未确认最新" : "正在检查更新");
  return <span className={`note-cache-status${failed ? " status-error" : ""}`} role="status" title={message}>{message}</span>;
}

export function Workspace({ user, defaultDataOwner }: { user: import("../../shared/account").AccountIdentity; defaultDataOwner: boolean }) {
  useLocale();
  useAppNavigation();
  const params = useParams();
  const selectedId = params.id ? Number(params.id) : undefined;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { layout: preferredLayout, setLayout, theme, setTheme, sort, syncIntervalSeconds } = useUiStore();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [localPanel,setLocalPanel]=useState<{noteId?:number} | null>(null);
  useEffect(()=>{const refresh=()=>{void queryClient.invalidateQueries({queryKey:["user",user.id,"notes"]});void queryClient.invalidateQueries({queryKey:["user",user.id,"note"]});};window.addEventListener("uranus-local-metadata",refresh);return()=>window.removeEventListener("uranus-local-metadata",refresh);},[user.id,queryClient]);
  const [noteMenu, setNoteMenu] = useState<{ note: NoteListItem; anchor: PopupAnchor; workspace?: boolean } | null>(null);
  const [appMenu, setAppMenu] = useState<HTMLElement | null>(null);
  const [accountMenu, setAccountMenu] = useState<PopupAnchor | null>(null);
  const [switching, setSwitching] = useState(false);
  const [exportNote, setExportNote] = useState<{ noteId: number; folderId: number; anchor: PopupAnchor } | null>(null);
  const [infoNote, setInfoNote] = useState<{ note: NoteListItem; anchor: PopupAnchor } | null>(null);
  const [folderDialog, setFolderDialog] = useState<FolderDialogState | null>(null);
  const [copyCloud, setCopyCloud] = useState<NoteListItem | null>(null);
  const [moveMenu, setMoveMenu] = useState(false);
  const [menuBusy, setMenuBusy] = useState(false);
  const undoReturnId = useRef<number | null>(null);
  const importInput = useRef<HTMLInputElement>(null);
  const [deletedNote, setDeletedNote] = useState<NoteDetail>();
  const [notice, setNotice] = useState("");
  const [noticeClosing, setNoticeClosing] = useState(false);
  useEffect(() => { if (notice) setNoticeClosing(false); }, [notice]);
  const [jobId, setJobId] = useState<string>();
  const job = useQuery({ queryKey: ["user", user.id, "maintenance-job", jobId], enabled: Boolean(jobId), queryFn: () => getMaintenanceJob(jobId!), refetchInterval: query => ["succeeded", "failed"].includes(query.state.data?.status ?? "") ? false : 5000 });
  useEffect(() => { if (job.data?.status === "succeeded") { setNotice(t("永久删除任务已完成"));if(jobId)void reconcileDeletion(jobId,count=>confirm(t("按已确认的固定删除范围，清理此浏览器的 {0} 篇本机内容？",count))).catch(error=>setNotice(error.message)); void queryClient.invalidateQueries({ queryKey: ["user", user.id, "notes"] }); } else if (job.data?.status === "failed") setNotice(t("删除任务失败，可重试；未完成的资源保留在后台任务中")); }, [job.data?.status, queryClient]);
  const listRef = useRef<HTMLDivElement>(null);
  const listPositions = useRef(new Map<string, { id: string; offset: number; scrollTop: number }>());
  const [scope, setScope] = useState<Scope>({ kind: "none" });
  const [recentIds, setRecentIds] = useState(() => readReadingHistory(user.id).map(entry => entry.id));
  const layout = scope.kind === "none" && !selectedId ? "three" : preferredLayout;
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [saveSignals] = useState(() => new SaveSignals());
  const [copyText, setCopyText] = useState("");
  const selectedIdRef = useRef(selectedId); selectedIdRef.current = selectedId;
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [draftCandidate, setDraftCandidate] = useState<Draft>();
  const draftCandidateRef = useRef(draftCandidate); draftCandidateRef.current = draftCandidate;
  const [editorEpoch, setEditorEpoch] = useState(0);
  const [titleHost, setTitleHost] = useState<HTMLDivElement | null>(null);
  const [modeHost, setModeHost] = useState<HTMLSpanElement | null>(null);
  const [conflictLatest, setConflictLatest] = useState<NoteDetail>();
  const queues = useRef(new Map<number, NoteSaveQueue>());
  const [locked, setLocked] = useState(false);
  const [logoutError, setLogoutError] = useState("");
  useEffect(() => () => { for (const queue of queues.current.values()) queue.dispose(); queues.current.clear(); closePopups(); }, []);
  const beforeSensitiveChange = async () => {
    // A copy to the cloud has to stop, and clean up after itself, while requests are still made as this account.
    if (copyInProgress() && !(await settleActiveCopy(() => confirm(t("复制到云端正在进行。确定取消复制并删除不完整副本后继续？取消则返回。"))))) throw new Error(t("已取消"));
    await flushLocalControllers();
    if (![...queues.current.values()].some(queue => queue.hasUnsaved())) return;
    if (confirm(t("有未同步修改。确定先同步再继续？取消后可选择放弃或返回。"))) {
      for (const queue of queues.current.values()) await queue.flush();
      if ([...queues.current.values()].some(queue => queue.hasUnsaved())) throw new Error(t("同步未完成，请先处理保存问题"));
    } else {
      if (!confirm(t("放弃当前未同步修改并继续？取消则返回编辑。"))) throw new Error(t("已取消"));
      for (const [id, queue] of queues.current) { queue.resolveWithServer(queryClient.getQueryData<NoteDetail>(["user", user.id, "note", id])?.revision ?? 0); queue.dispose(); }
      queues.current.clear();
      await clearDrafts(user.id);
    }
  };
  const exitAccount = async () => {
    try {
      if (!locked) { await beforeSensitiveChange(); for (const queue of queues.current.values()) queue.dispose(); activateIdentity(null); setLocked(true); }
      await logout();
    } catch (error) { setLogoutError((error as Error).message); }
  };
  const confirmSwitchedAccount = async () => {
    try {
      const session = await getSession();
      notifyAccountChange();
      await queryClient.cancelQueries();
      queryClient.clear();
      queryClient.setQueryData(["session"], session);
      navigate(session.authenticated ? "/" : "/login", { replace: true });
      // Switching back to the same user may keep this Workspace mounted.
      queues.current.clear(); setLocked(false); setSwitching(false); setAccountMenu(null); setLogoutError("");
    } catch (error) { setLogoutError((error as Error).message); }
  };
  const changeAccount = async (target: { userId: string; switchToken: string } | { email: string; password: string }) => {
    await beforeSensitiveChange();
    for (const queue of queues.current.values()) queue.dispose();
    activateIdentity(null); setSwitching(true); setLocked(true); setLogoutError("");
    await queryClient.cancelQueries();
    try {
      if ("userId" in target) await switchAccount(target.userId, target.switchToken);
      else await login(target.email, target.password);
      await confirmSwitchedAccount();
    } catch (error) {
      // The server may have changed Cookie before a response was lost. Never
      // restore the old editor on assumption; re-read authoritative identity.
      setLogoutError((error as Error).message);
    }
  };
  useEffect(() => { for (const queue of queues.current.values()) queue.setSyncInterval(syncIntervalSeconds * 1000); }, [syncIntervalSeconds]);
  useEffect(() => {
    const online = () => { for (const queue of queues.current.values()) queue.retryOnline(); };
    window.addEventListener("online", online);
    return () => window.removeEventListener("online", online);
  }, []);
  useEffect(() => { setCopyText(""); }, [selectedId]);

  useEffect(() => { const timer = window.setTimeout(() => setDebouncedSearch(search), 300); return () => window.clearTimeout(timer); }, [search]);
  const filters = useMemo<NoteFilters>(() => ({
    ids: scope.kind === "recent" ? [...recentIds].sort((a, b) => a - b) : undefined,
    folderId: scope.kind === "folder" ? scope.folderId : undefined,
    starred: scope.kind === "starred",
    deleted: scope.kind === "trash",
    q: debouncedSearch,
    sortBy: sort.by,
    sortDir: sort.dir,
  }), [scope, debouncedSearch, sort, recentIds]);
  const folders = useQuery({ queryKey: ["user", user.id, "folders"], queryFn: listFolders });
  useEffect(() => {
    if (!folders.data || selectedId || !window.matchMedia("(max-width: 767px)").matches) return;
    const first = folders.data[0];
    setScope(current => current.kind !== "none" ? current : first ? { kind: "folder", folderId: first.id } : { kind: "all" });
  }, [folders.data, selectedId]);
  const workspaceRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const workspace = workspaceRef.current;
    const viewport = window.visualViewport;
    if (!workspace || !viewport) return;
    const update = () => {
      const unzoomed = Math.abs(viewport.scale - 1) < 0.01;
      // An absolute workspace uses document coordinates. iOS can pan the
      // document itself while focusing a caret, even with overflow hidden.
      workspace.style.setProperty("--editor-viewport-top", unzoomed ? Math.max(0, viewport.pageTop) + "px" : "0px");
      workspace.style.setProperty("--editor-viewport-height", unzoomed ? viewport.height + "px" : "100dvh");
    };
    let frame = 0;
    let settle = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; update(); });
    };
    const settleViewport = () => {
      schedule();
      // Standalone WebKit can report the pre-keyboard viewport during focusout.
      window.clearTimeout(settle);
      settle = window.setTimeout(schedule, 350);
    };
    const resumeViewport = () => { if (document.visibilityState === "visible") settleViewport(); };
    update();
    viewport.addEventListener("resize", schedule);
    viewport.addEventListener("scroll", schedule);
    window.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    window.addEventListener("pageshow", settleViewport);
    document.addEventListener("visibilitychange", resumeViewport);
    workspace.addEventListener("focusout", settleViewport);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(settle);
      viewport.removeEventListener("resize", schedule);
      viewport.removeEventListener("scroll", schedule);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("pageshow", settleViewport);
      document.removeEventListener("visibilitychange", resumeViewport);
      workspace.removeEventListener("focusout", settleViewport);
    };
  }, []);
  const notes = useInfiniteQuery({ queryKey: ["user", user.id, "notes", filters], enabled: scope.kind !== "none" && (scope.kind !== "recent" || recentIds.length > 0), initialPageParam: 1, queryFn: ({ pageParam, signal }) => listNotes(filters, pageParam, signal), getNextPageParam: page => page.hasMore ? page.page + 1 : undefined });
  const itemsById = new Map(notes.data?.pages.flatMap(page => page.items).map(note => [note.id, note]) ?? []);
  const noteItems = scope.kind === "none" ? [] : scope.kind === "recent" ? recentIds.flatMap(id => itemsById.get(id) ?? []) : [...itemsById.values()];
  const listKey = JSON.stringify(filters);
  const rememberList = () => {
    const list = listRef.current; if (!list || list.clientHeight === 0) return;
    const top = list.getBoundingClientRect().top;
    const row = Array.from(list.querySelectorAll<HTMLElement>("[data-note-id]")).find(item => item.getBoundingClientRect().bottom > top);
    if (row) listPositions.current.set(listKey, { id: row.dataset.noteId!, offset: row.getBoundingClientRect().top - top, scrollTop: list.scrollTop });
  };
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const list = listRef.current; if (!list || !list.clientHeight) return;
      const saved = listPositions.current.get(listKey);
      const row = saved && list.querySelector<HTMLElement>('[data-note-id="' + saved.id + '"]');
      list.scrollTop = row && saved ? list.scrollTop + row.getBoundingClientRect().top - list.getBoundingClientRect().top - saved.offset : saved?.scrollTop ?? 0;
    });
    return () => cancelAnimationFrame(frame);
  }, [listKey, selectedId, layout, notes.data]);
  useEffect(() => { closePopups(); setNoteMenu(null); setMoveMenu(false); }, [selectedId]);
  const [cachedPreview, setCachedPreview] = useState<NoteDetail>();
  const [checkingPreview, setCheckingPreview] = useState<{ id: number; visit: number }>();
  const [serverUpdate, setServerUpdate] = useState<NoteDetail>();
  const [confirmedOpen, setConfirmedOpen] = useState<{ id: number; visit: number }>();
  const visit = useRef({ id: selectedId, sequence: 0 });
  if (visit.current.id !== selectedId) { visit.current = { id: selectedId, sequence: visit.current.sequence + 1 }; }
  const forceValidation = useRef(false);
  const backgroundValidation = useRef(false);
  const selected = useQuery({ queryKey: ["user", user.id, "note", selectedId], queryFn: async ({ signal }) => {
    const visitSequence = visit.current.sequence;
    const force = forceValidation.current; forceValidation.current = false;
    const background = backgroundValidation.current; backgroundValidation.current = false;
    try {
      const note = await getNote(selectedId!, signal, { force, background, preview: cached => {
        if (!signal.aborted && selectedIdRef.current === cached.id && visit.current.sequence === visitSequence) {
          setCachedPreview(cached);
          setCheckingPreview({ id: cached.id, visit: visitSequence });
        }
      } });
      if (signal.aborted) throw new DOMException("Cancelled", "AbortError");
      if(note.storage==="local"){if(selectedIdRef.current===note.id && visit.current.sequence===visitSequence)setConfirmedOpen({id:note.id,visit:visitSequence});return note;}
      const shownContent = queues.current.get(note.id)?.localContent() ?? queryClient.getQueryData<NoteDetail>(["user", user.id, "note", note.id])?.content;
      if (JSON.stringify(shownContent) !== JSON.stringify(note.content)) setServerUpdate(note);
      queues.current.get(note.id)?.observeServer(note);
      if (cacheBaselineUnsafe(note.id)) {
        await markDraftBaselineUntrusted(note.id, user.id).catch(() => {});
        if (signal.aborted) throw new DOMException("Cancelled", "AbortError");
        setDraftCandidate(draft => draft?.noteId === note.id ? { ...draft, baselineUntrusted: true } : draft);
        setConflictLatest(note);
      }
      if (selectedIdRef.current === note.id && visit.current.sequence === visitSequence) setConfirmedOpen({ id: note.id, visit: visitSequence });
      return note;
    } catch (error) {
      if ((error as ApiClientError).status === 404) { queues.current.get(selectedId!)?.stopInaccessible(); setCachedPreview(undefined); }
      throw error;
    }
  }, enabled: Number.isSafeInteger(selectedId), retry: false, staleTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false });
  const unavailable = (selected.error as ApiClientError | null)?.status === 404 || (selected.error as ApiClientError | null)?.status === 401;
  const selectedNote = unavailable ? undefined : selected.data ?? (cachedPreview?.id === selectedId ? cachedPreview : undefined);
  const cacheGate = confirmedOpen?.id !== selectedId || confirmedOpen?.visit !== visit.current.sequence;
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === "visible" && selectedIdRef.current) { backgroundValidation.current = true; void selected.refetch(); } };
    const stop = installCacheNotifications(id => {
      void queryClient.invalidateQueries({ queryKey: ["user", user.id, "notes"], refetchType: "none" });
      if (id === undefined || id === selectedIdRef.current) refresh();
    });
    window.addEventListener("focus", refresh); window.addEventListener("online", refresh); document.addEventListener("visibilitychange", refresh);
    return () => { stop(); window.removeEventListener("focus", refresh); window.removeEventListener("online", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, [selectedId, user.id, queryClient]);
  const openedId = selectedNote && selectedNote.deletedAt === null ? selectedNote.id : undefined;
  useEffect(() => {
    if (openedId !== undefined) setRecentIds(markNoteOpened(user.id, openedId));
  }, [openedId, user.id]);
  useEffect(() => {
    if (selected.data) { try { localStorage.setItem("uranus.lastNote." + user.id, String(selected.data.id)); } catch { /* optional preference */ } }
  }, [selected.data?.id, user.id]);
  useEffect(() => {
    // Direct note URLs establish their notebook; the home page never restores a stale selection.
    if (scope.kind === "none" && selectedNote) setScope(selectedNote.deletedAt ? { kind: "trash" } : { kind: "folder", folderId: selectedNote.folderId });
  }, [scope.kind, selectedNote]);
  useEffect(() => {
    setDraftCandidate(undefined);
    let cancelled = false;
    if (selected.data?.storage === "remote") void getDraft(selected.data.id, user.id).then(async draft => draft ?? (defaultDataOwner ? await getDraft(selected.data!.id, user.id, true) : undefined)).then(draft => { if (!cancelled) setDraftCandidate(draft); }).catch((error: Error) => { if (!cancelled) saveSignals.update(selected.data!.id, { error: t("无法读取本地草稿：{0}", error.message) }); });
    return () => { cancelled = true; };
  }, [selected.data?.id]);

  const queueFor = (note: NoteDetail) => {
    if(note.storage!=="remote")throw new Error("LOCAL_CONTENT_REQUIRES_LOCAL_QUEUE");
    let queue = queues.current.get(note.id);
    if (!queue) {
      queue = new NoteSaveQueue(note.id, note.revision, (status, saved, error, info) => {
        saveSignals.update(note.id, { status, error: error?.message ?? "", info: info ?? { localSaved: false } });
        if (status === "conflict") setConflictLatest((error as ApiClientError | undefined)?.body?.error.latest);
        if (saved) queryClient.setQueryData(["user", user.id, "note", saved.id], saved);
        if (status === "saved") {
          void queryClient.invalidateQueries({ queryKey: ["user", user.id, "notes"] });
          void queryClient.invalidateQueries({ queryKey: ["user", user.id, "folders"] });
        }
      });
      queues.current.set(note.id, queue);
    }
    queue.updateRevision(note.revision);
    queue.setSyncInterval(useUiStore.getState().syncIntervalSeconds * 1000);
    return queue;
  };

  const createMutation = useMutation({
    mutationFn: () => {const folder=scope.kind==="folder"?folders.data?.find(item=>item.id===scope.folderId):undefined;return folder?.storage==="local"?createLocal(folder.id):createNote(folder?.id);},
    onError: error => setNotice(t("新建失败：{0}", error.message)),
    onSuccess: async (note) => { await Promise.all([queryClient.invalidateQueries({ queryKey: ["user", user.id, "notes"] }), queryClient.invalidateQueries({ queryKey: ["user", user.id, "folders"] })]); navigate(`/notes/${note.id}`); },
  });
  const restoreMutation = useMutation({
    mutationFn: (note: NoteDetail) => note.storage==="local"?localRemove(note.id,note.revision,true):restoreNote(note.id, note.revision),
    onSuccess: async (note) => { queryClient.setQueryData(["user", user.id, "note", note.id], note); setDeletedNote(undefined); setNotice(t("笔记已恢复")); if (undoReturnId.current === note.id && !selectedIdRef.current) navigate(`/notes/${note.id}`); undoReturnId.current = null; await queryClient.invalidateQueries(); },
    onError: error => setNotice(t("恢复失败：{0}", error.message)),
  });

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey)) return;
      if (event.key.toLowerCase() === "n") { event.preventDefault(); createMutation.mutate(); }
      if (event.altKey && ["1", "2", "3"].includes(event.key)) { event.preventDefault(); setLayout(event.key === "1" ? "three" : event.key === "2" ? "two" : "focus"); }
      if (event.shiftKey && event.key.toLowerCase() === "f") { event.preventDefault(); document.getElementById("global-search")?.focus(); }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [createMutation, setLayout]);
  useEffect(() => {
    const persistOnExit = () => { for (const queue of queues.current.values()) void queue.flush(true); };
    const visibility = () => { if (document.visibilityState === "hidden") persistOnExit(); };
    const beforeUnload = (event: BeforeUnloadEvent) => { if ([...queues.current.values()].some(queue => queue.hasUnsaved())) { for (const queue of queues.current.values()) void queue.flush(true); event.preventDefault(); } };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", persistOnExit);
    window.addEventListener("beforeunload", beforeUnload);
    return () => { document.removeEventListener("visibilitychange", visibility); window.removeEventListener("pagehide", persistOnExit); window.removeEventListener("beforeunload", beforeUnload); };
  }, []);
  useEffect(() => {
    const save = (event: KeyboardEvent) => {
      if (event.isComposing || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "s" || !selectedNote || selectedNote.storage==="local" || selectedNote.deletedAt || document.querySelector('[role="dialog"]')) return;
      event.preventDefault();
      if (!["saving", "saved", "idle", "conflict"].includes(saveSignals.get(selectedNote.id).status)) void queueFor(selectedNote).flush();
    };
    window.addEventListener("keydown", save);
    return () => window.removeEventListener("keydown", save);
  }, [selectedNote]);

  const chooseScope = (next: Scope) => {void persistBeforeNavigation(()=>{if(selectedNote?.storage==="remote")void queueFor(selectedNote).flush();else if(selectedNote)void localControllers.get(selectedNote.id)?.flush().catch(error=>setNotice(t(error.message)));rememberList();setSearch("");setDebouncedSearch("");setScope(next);setVersionsOpen(false);navigate("/");if(layout==="focus")setLayout("three");});};
  const backToList = (note: NoteDetail) => {
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused.closest(".editor-panel")) focused.blur();
    void queueFor(note).flush();
    setVersionsOpen(false);
    if (layout === "focus") setLayout("two");
    navigate("/");
  };
  const openNoteMenu = (note: NoteListItem, anchor: PopupAnchor, workspace = false) => { setNoteMenu({ note, anchor, workspace }); setMoveMenu(false); };
  const manageNote = async (patch: NotePatch | "delete" | "restore" | "permanent") => {
    if (!noteMenu || menuBusy) return;
    const target = noteMenu.note;
    if (target.id === selectedId && cacheGate) { setNotice(t("正在检查更新")); return; }
    setMenuBusy(true);
    try {
      if(target.storage==="local") {
        const current=await getNoteMetadata(target.id);
        if(typeof patch!=="string")await localMetadata(current,patch);
        else if(patch==="permanent") {if(!confirm(t("永久删除服务端记录及此浏览器的唯一副本？其他浏览器内容不会立即清除。")))return;const accepted=await purgeLocal(current);setJobId(accepted.job_id);navigate("/");}
        else {await localControllers.get(target.id)?.close();const changed=await localRemove(target.id,current.revision,patch==="restore");queryClient.setQueryData(["user",user.id,"note",target.id],changed);if(patch==="delete"){setDeletedNote(changed);navigate("/");}}
        setNoteMenu(null);await queryClient.invalidateQueries({queryKey:["user",user.id,"notes"]});await queryClient.invalidateQueries({queryKey:["user",user.id,"folders"]});return;
      }
      const existingQueue = queues.current.get(target.id);
      if (existingQueue) { await existingQueue.flush(); if (existingQueue.hasUnsaved()) throw new Error(t("请先解决目标笔记的保存问题")); }
      if (patch === "permanent" && !confirm(t("永久删除这篇笔记及其历史附件？此操作不能撤销。"))) return;
      const current = queryClient.getQueryData<NoteDetail>(["user", user.id, "note", target.id]);
      const revision = existingQueue && current ? current.revision : target.revision;
      if (patch === "delete") { const deleted = await removeNote(target.id, revision); setDeletedNote(deleted); undoReturnId.current = selectedIdRef.current === target.id ? target.id : null; setNotice(t("已移入最近删除")); if (selectedIdRef.current === target.id) navigate("/", { replace: true }); }
      else if (patch === "restore") { const restored = await restoreNote(target.id, revision); queryClient.setQueryData(["user", user.id, "note", target.id], restored); setNotice(t("笔记已恢复")); }
      else if (patch === "permanent") { const job = await hardDeleteNote(target.id, revision); setJobId(job.job_id); setNotice(t("永久删除任务已入队，正在处理中")); if (selectedIdRef.current === target.id) navigate("/", { replace: true }); }
      else if (existingQueue || selectedIdRef.current === target.id) {
        const detail = current ?? await getNote(target.id); const queue = queueFor(detail); queue.enqueue(patch, 0); await queue.flush(); if (queue.hasUnsaved()) throw new Error(t("修改尚未同步，请检查保存状态"));
      } else { const result = await patchNote(target.id, revision, patch); queryClient.setQueryData(["user", user.id, "note", target.id], result.note); }
      setNoteMenu(null); await queryClient.invalidateQueries({ queryKey: ["user", user.id, "notes"] }); await queryClient.invalidateQueries({ queryKey: ["user", user.id, "folders"] });
    } catch (error) { setNotice(t("操作失败：") + (error as Error).message); }
    finally { setMenuBusy(false); }
  };
  if (locked) return <main className="center-message"><p>{switching ? t("正在切换账号；确认账号前暂停编辑。") : t("界面已锁定；仅在服务器确认后完成退出。")}</p><p role="alert">{logoutError}</p>{switching ? logoutError && <button onClick={() => void confirmSwitchedAccount()}>{t("重新确认账号")}</button> : <button onClick={() => void exitAccount()}>{t("重试退出")}</button>}</main>;
  const importMarkdownFile = async (file: File) => {
    try { const folder=scope.kind==="folder"?folders.data?.find(item=>item.id===scope.folderId):undefined;
      let note:NoteDetail;
      if(folder?.storage==="local") {note=await localImportMarkdown(folder.id,await file.text(),title=>prompt(t("将上传的标题（可留空）"),title));}
      else note=await importMarkdown(await file.text(),folder?.id); await queryClient.invalidateQueries(); navigate(`/notes/${note.id}`); }
    catch (error) { alert((error as Error).message); }
  };
  const closeAppActions = () => { setNoteMenu(null); setAppMenu(null); };
  const appActions = <div className="workspace-menu-actions">
    <button onClick={()=>{closeAppActions();setLocalPanel({});}}>{t("本机数据")}</button>
    <button title={t("设置")} onClick={() => { closeAppActions(); setSettingsOpen(true); }}><SettingsIcon />{t("设置")}</button>
    <button className="mobile-only-action" title={t("导入 Markdown")} onClick={() => { closeAppActions(); importInput.current?.click(); }}><FileUp />{t("导入 Markdown")}</button>
    <button title={t("切换账号")} onClick={() => {
      const anchor = document.querySelector<HTMLElement>(".note-more, .workspace-more");
      closeAppActions(); if (anchor) setAccountMenu(anchor);
    }}><LogOut />{t("切换账号")}</button>
    <button title={t("切换主题")} onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>{theme === "dark" ? <Sun /> : <Moon />}{t("切换主题")}</button>
    <button title={t("退出")} onClick={() => { closeAppActions(); void exitAccount(); }}><LogOut />{t("退出")}</button>
  </div>;
  return <main ref={workspaceRef} className={`workspace layout-${layout}`}>
    <input ref={importInput} type="file" accept=".md,text/markdown,text/plain" hidden aria-hidden="true" tabIndex={-1} onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void importMarkdownFile(file); }} />
    {layout === "three" && <aside className="sidebar">
      <div className="brand"><img src="/icon.svg" alt="" /><strong>Uranus</strong></div>
      <nav aria-label={t("笔记范围")}>
        <ScopeButton active={scope.kind === "all"} icon={<List />} label={t("全部笔记")} onClick={() => chooseScope({ kind: "all" })} />
        <ScopeButton active={scope.kind === "recent"} icon={<History />} label={t("最近打开")} onClick={() => chooseScope({ kind: "recent" })} />
        <ScopeButton active={scope.kind === "starred"} icon={<Star />} label={t("已加星标")} onClick={() => chooseScope({ kind: "starred" })} />
        <ScopeButton active={scope.kind === "trash"} icon={<Trash2 />} label={t("最近删除")} onClick={() => chooseScope({ kind: "trash" })} />
        <div className="nav-heading"><span>{t("文件夹")}</span><button aria-label={t("新建文件夹")} onClick={() => setFolderDialog({ kind: "create" })}><FolderPlus /></button></div>
        {folders.data?.map((folder) => <div className="folder-row" key={folder.id}><ScopeButton active={scope.kind === "folder" && scope.folderId === folder.id} icon={folder.storage==="local"?<Laptop />:<Folder />} label={`${folder.name} (${folder.noteCount})`} ariaLabel={folder.storage==="local"?t("本机笔记本 {0}",`${folder.name} (${folder.noteCount})`):undefined} onClick={() => chooseScope({ kind: "folder", folderId: folder.id })} /><button className="folder-menu" aria-label={t("管理 {0}", folder.name)} aria-haspopup="dialog" onClick={() => setFolderDialog({ kind: "manage", folder })}><MoreHorizontal /></button></div>)}
      </nav>
    </aside>}

    {layout !== "focus" && <section className="note-list-panel">
      <div className="mobile-notebook-bar">
        <Folder aria-hidden="true" />
        <div className="mobile-select"><select aria-label={t("选择笔记本")} value={scope.kind === "folder" ? `folder:${scope.folderId}` : scope.kind} onChange={event => {
          const value = event.target.value;
          if (value.startsWith("folder:")) chooseScope({ kind: "folder", folderId: Number(value.slice(7)) });
          else if (value === "all" || value === "starred" || value === "trash" || value === "recent") chooseScope({ kind: value });
        }}>
          <option value="none" disabled>{t("请选择笔记本")}</option>
          <option value="all">{t("全部笔记")}</option>
          <option value="recent">{t("最近打开")}</option>
          <option value="starred">{t("已加星标")}</option>
          <option value="trash">{t("最近删除")}</option>
          {folders.data?.map(folder => <option key={folder.id} value={`folder:${folder.id}`}>{folder.name} ({folder.noteCount})</option>)}
        </select><ChevronDown aria-hidden="true" /></div>
      </div>
      {folders.error && <div className="mobile-notebook-error" role="alert">{t("笔记本加载失败")} <button onClick={() => void folders.refetch()}>{t("重试")}</button></div>}
      <header className="list-header">
        {layout === "two" && <button aria-label={t("展开侧栏")} onClick={() => setLayout("three")}><ChevronLeft /></button>}
        <div className="search-box"><Search /><input id="global-search" aria-label={t("搜索标题和正文")} placeholder={t("搜索标题和正文")} value={search} onChange={(event) => setSearch(event.target.value)} />{search && <button aria-label={t("清空搜索")} onClick={() => setSearch("")}>×</button>}</div>
        {scope.kind === "trash" && <button title={t("清空回收站")} onClick={async () => { try { const all = await listNotes({ deleted: true }); if (confirm(t("永久删除最近删除中的全部 {0} 篇笔记及历史附件？无法恢复，不限于当前搜索结果。", all.totalCount ?? all.items.length))) { const task = await emptyLocalAwareTrash(); setJobId(task.job_id); setNotice(t("清空回收站已入队，正在处理中")); await queryClient.invalidateQueries({ queryKey: ["user", user.id, "notes"] }); } } catch (error) { setNotice(t("清空失败：{0}", (error as Error).message)); } }}><Trash2 /></button>}
        <label className="import-button" title={t("导入 Markdown")}><input type="file" accept=".md,text/markdown,text/plain" onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void importMarkdownFile(file); }} />{t("导入 Markdown")}</label>
        <button className="icon-primary" aria-label={t("新建笔记")} title={t("新建笔记 (⌘N)")} onClick={() => createMutation.mutate()}><FilePlus2 /></button>
      </header>
      <div className="list-options">{scope.kind === "recent" ? <span>{t("最近打开")}</span> : <SortControls />}</div>
      {search && scope.kind !== "none" && <div className="search-feedback" role="status">{t("本机笔记仅搜索标题")} · {t("范围：")}{scope.kind === "folder" ? folders.data?.find(f => f.id === scope.folderId)?.name : ({ all: t("全部笔记"), starred: t("已加星标"), recent: t("最近打开"), trash: t("最近删除") })[scope.kind]} · {search !== debouncedSearch || notes.isFetching ? t("正在搜索…") : notes.error ? t("搜索失败") : noteItems.length ? t("匹配 {0} 篇", notes.data?.pages[0]?.totalCount ?? noteItems.length) : t("无匹配结果")}</div>}
      <div className="note-list" ref={listRef} onScroll={rememberList} aria-busy={notes.isLoading || search !== debouncedSearch}>
        {scope.kind === "none" && <div className="empty-state">{t("请选择笔记本或“全部笔记”查看内容。")}</div>}
        {scope.kind !== "none" && notes.isLoading && <div className="empty-state" role="status">{t("正在加载笔记…")}</div>}
        {(search === debouncedSearch ? noteItems : []).map((note) => <div key={note.id} className="note-row-wrapper" data-note-id={note.id} onContextMenu={event => { event.preventDefault(); openNoteMenu(note, pointAnchor(event.currentTarget, event.clientX, event.clientY)); }} onKeyDown={event => { if (!event.nativeEvent.isComposing && event.shiftKey && event.key === "F10") { event.preventDefault(); openNoteMenu(note, event.currentTarget.querySelector<HTMLElement>(".note-row-more")!); } }}>
          <button className={`note-row ${selectedId === note.id ? "active" : ""}`} onClick={() => { rememberList(); void persistBeforeNavigation(()=>navigate(`/notes/${note.id}`)); }}>
          <span className="note-row-main"><span className="note-row-title"><strong>{note.title || t("未命名笔记")}</strong>{note.pinned && <Pin className="tiny" />}{note.starred && <Star className="tiny filled" />}{note.storage==="local" && <span className="note-row-local" role="img" aria-label={t("本机笔记本")}><Laptop className="tiny" /></span>}</span>
          {note.storage==="local" ? <LocalRowSummary note={note} /> : note.searchMatch ? <p><SearchSnippet match={note.searchMatch} /></p> : note.snippet.trim() !== note.title.trim() ? <p>{note.snippet || t("暂无内容")}</p> : !note.title && <p>{t("暂无内容")}</p>}<time title={new Date(sort.by === "created_at" ? note.createdAt : note.updatedAt).toLocaleString()}>{sort.by === "created_at" ? t("创建") : t("更新")} · {noteTime(sort.by === "created_at" ? note.createdAt : note.updatedAt)}</time></span>
          {note.storage==="remote" && note.thumbnailAttachmentId && <img className="note-thumb" src={`/api/attachments/${encodeURIComponent(note.thumbnailAttachmentId)}`} alt="" loading="lazy" decoding="async" onError={event => { event.currentTarget.style.display = "none"; }} />}
          </button><button className="note-row-more" aria-label={t("管理笔记：{0}", note.title || t("未命名笔记"))} aria-haspopup="dialog" aria-expanded={noteMenu?.note.id === note.id} onClick={event => openNoteMenu(note, event.currentTarget)}><MoreHorizontal /></button>
        </div>)}
        {scope.kind !== "none" && notes.hasNextPage && <button className="load-more" disabled={notes.isFetchingNextPage} onClick={() => void notes.fetchNextPage()}>{t("加载更多笔记")}</button>}
        {scope.kind !== "none" && notes.error && <div role="alert">{t("列表加载失败")} <button onClick={() => void notes.refetch()}>{t("重试")}</button></div>}
        {scope.kind !== "none" && !notes.isLoading && !notes.error && noteItems.length === 0 && search === debouncedSearch && <div className="empty-state">{search ? t("没有匹配的笔记，试试其他关键词或范围。") : scope.kind === "recent" ? t("还没有最近打开的笔记") : t("这里还没有笔记")}</div>}
      </div>
    </section>}

    <section className="editor-panel">
      {!selectedNote && <header className="editor-meta"><NavigationButtons /></header>}
      {selectedNote?.storage==="local" ? <LocalNotePane key={selectedNote.id} note={selectedNote} userId={user.id} folders={folders.data ?? []} onBack={()=>navigate("/")} onMenu={anchor=>openNoteMenu(selectedNote,anchor,true)} onMetadata={async patch=>{await localMetadata(await getNoteMetadata(selectedNote.id),patch);await queryClient.invalidateQueries({queryKey:["user",user.id,"notes"]});}} /> : selectedNote ? <>
        <header className="editor-meta">
          <NavigationButtons />
          <button className="back-to-list" aria-label={t("返回笔记列表")} onClick={() => backToList(selectedNote)}><ChevronLeft /></button>
          {layout !== "three" && <button aria-label={t("三栏视图")} onClick={() => setLayout("three")}><LayoutPanelLeft /></button>}
          {layout === "three" && <button aria-label={t("收起侧栏")} onClick={() => setLayout("two")}><PanelLeftClose /></button>}
          <div className="note-identity"><div ref={setTitleHost} className="note-title-host" />
            {!cacheGate && <SaveFeedback signals={saveSignals} id={selectedNote.id} />}
            <CacheReadStatus key={`${selectedNote.id}-${visit.current.sequence}`} checking={cacheGate && selected.isFetching && checkingPreview?.id === selectedId && checkingPreview?.visit === visit.current.sequence} failed={Boolean(selected.error) && !selected.isFetching} />
          </div>
          <button className="note-refresh" aria-label={t("检查笔记更新")} title={t("检查笔记更新")} disabled={selected.isFetching} onClick={() => { forceValidation.current = true; backgroundValidation.current = false; void selected.refetch(); }}><RefreshCw aria-hidden="true" /></button>
          <span ref={setModeHost} className="mode-host" />
          <button disabled={cacheGate} className={selectedNote.pinned ? "active" : ""} title={t("置顶")} onClick={() => queueFor(selectedNote).enqueue({ pinned: !selectedNote.pinned }, 0)}><Pin /></button>
          <button disabled={cacheGate} className={selectedNote.starred ? "active" : ""} title={t("星标")} aria-pressed={selectedNote.starred} onClick={() => queueFor(selectedNote).enqueue({ starred: !selectedNote.starred }, 0)}><Star fill={selectedNote.starred ? "currentColor" : "none"} /></button>
          {!selectedNote.deletedAt && <select disabled={cacheGate} className="folder-select" aria-label={t("移动到文件夹")} value={selectedNote.folderId} onChange={(event) => queueFor(selectedNote).enqueue({ folder_id: Number(event.target.value) }, 0)}>{folders.data?.map((folder) => <option key={folder.id} value={folder.id}>{folder.name}</option>)}</select>}
          <button title={t("版本历史")} aria-label={t("版本历史")} aria-expanded={versionsOpen} onClick={() => setVersionsOpen((value) => !value)}><History /></button>
          <button className="note-more" aria-label={t("笔记更多")} aria-haspopup="dialog" onClick={event => openNoteMenu(selectedNote, event.currentTarget, true)}><MoreHorizontal /></button>
        </header>
        <SaveFeedback banner signals={saveSignals} id={selectedNote.id} retry={() => void queueFor(selectedNote).flush()} copy={() => { const value = JSON.stringify(queueFor(selectedNote).localContent() ?? selectedNote.content, null, 2); void navigator.clipboard.writeText(value).then(() => setNotice(t("已复制未保存正文 JSON")), () => setCopyText(value)); }} />
        {copyText && <div className="draft-banner"><label>{t("请手工选择并复制")}<textarea aria-label={t("未保存内容")} readOnly value={copyText} onFocus={e => e.currentTarget.select()} /></label><button onClick={() => setCopyText("")}>{t("关闭")}</button></div>}
        {draftCandidate && <div className="draft-banner"><span>{t("发现")} {new Date(draftCandidate.updatedAt).toLocaleString()} {t("的本机未提交草稿")}{draftCandidate.baseRevision !== selectedNote.revision ? t("；服务器版本已改变") : ""}。</span><button onClick={() => {
          try { if (!supportsSchema(draftCandidate.contentSchemaVersion)) throw new Error(t("草稿版本不受支持，请升级应用")); validateAndDeriveContent(draftCandidate.content, draftCandidate.contentSchemaVersion); } catch (error) { setNotice((error as Error).message); return; }
          if (cacheGate || draftCandidate.baselineUntrusted || cacheBaselineUnsafe(selectedNote.id) || draftCandidate.baseRevision !== selectedNote.revision) { setNotice(t("服务器版本已改变，请先保留或复制本机草稿，不能直接覆盖服务器")); setCopyText(JSON.stringify(draftCandidate.content, null, 2)); return; }
          const local = { ...selectedNote, content: draftCandidate.content };
          queryClient.setQueryData(["user", user.id, "note", selectedNote.id], local);
          queueFor(selectedNote).enqueue({ content: draftCandidate.content as Record<string, unknown> }, 0);
          setDraftCandidate(undefined); setEditorEpoch((value) => value + 1);
        }}>{t("加载本地草稿")}</button><button onClick={() => { acceptCacheBaseline(selectedNote.id); void deleteDraftIfSequence(draftCandidate.noteId, draftCandidate.editSequence, user.id, draftCandidate.legacy); setDraftCandidate(undefined); }}>{t("使用服务器版")}</button></div>}
        {conflictLatest?.id === selectedNote.id && <div className="draft-banner conflict-banner"><span>{t("此笔记已在其他标签页或设备更新。选择服务器版会放弃本机未提交内容；也可把本机内容复制成新笔记。")}</span><button onClick={() => {
          queueFor(selectedNote).resolveWithServer(conflictLatest.revision); queryClient.setQueryData(["user", user.id, "note", selectedNote.id], conflictLatest); setConflictLatest(undefined); setEditorEpoch((value) => value + 1);
        }}>{t("使用服务器版")}</button><button onClick={async () => {
          const queue = queueFor(selectedNote); const content = queue.localContent(); if (!content) return;
          const copy = await createNoteWithContent(selectedNote.folderId, content as Record<string, unknown>);
          queue.resolveWithServer(conflictLatest.revision); queryClient.setQueryData(["user", user.id, "note", selectedNote.id], conflictLatest); setConflictLatest(undefined); await queryClient.invalidateQueries(); navigate(`/notes/${copy.id}`);
        }}>{t("复制本机内容")}</button></div>}
        <NoteEditor key={`${selectedNote.id}-${editorEpoch}`} note={selectedNote} readingUserId={user.id} titleHost={titleHost} modeHost={modeHost} readOnlyBecauseDeleted={selectedNote.deletedAt !== null} validationReadOnly={cacheGate} serverContent={serverUpdate?.id === selectedNote.id ? serverUpdate.content : undefined} canApplyServer={() => !queues.current.get(selectedNote.id)?.hasUnsaved() && !draftCandidateRef.current} onUploadState={uploading => saveSignals.update(selectedNote.id, { uploading })} onChange={(content) => queueFor(selectedNote).enqueue({ content: content as Record<string, unknown> })} onFlush={() => queueFor(selectedNote).flush()} onPersistLocal={() => queueFor(selectedNote).persistLocal()} />
        {versionsOpen && <VersionPanel userId={user.id} note={selectedNote} beforeAction={async () => { if (cacheGate) throw new Error(t("正在检查更新")); const queue = queueFor(selectedNote); await queue.flush(); if (queue.hasUnsaved()) throw new Error(t("请先解决正文保存问题")); }} onClose={() => setVersionsOpen(false)} onRestored={async (restored) => { queues.current.delete(restored.id); queryClient.setQueryData(["user", user.id, "note", restored.id], restored); setEditorEpoch(value => value + 1); await queryClient.invalidateQueries({ queryKey: ["user", user.id, "notes"] }); setVersionsOpen(false); }} />}
      </> : selected.error ? <div className="empty-editor"><h2>{t("笔记不存在或无权访问")}</h2></div> : null}
    </section>
    {notice && <div className={`notice${noticeClosing ? " is-leaving" : ""}`} role="status">{notice}{job.data?.status === "failed" && <button onClick={async () => { try { await retryMaintenanceJob(jobId!); setNotice(t("重试任务已入队，正在处理中")); await job.refetch(); } catch (error) { setNotice((error as Error).message); } }}>{t("重试删除任务")}</button>}{deletedNote && <button onClick={() => restoreMutation.mutate(deletedNote)} disabled={restoreMutation.isPending}>{t("撤销")}</button>}<button aria-label={t("关闭提示")} onClick={() => { setNoticeClosing(true); window.setTimeout(() => { setNotice(""); setDeletedNote(undefined); }, 160); }}>×</button></div>}
    {!selectedNote && <button className="workspace-more" aria-label={t("更多")} aria-haspopup="dialog" onClick={event => setAppMenu(event.currentTarget)}><MoreHorizontal /></button>}
    {appMenu && <Popup anchor={appMenu} title={t("更多")} close={() => setAppMenu(null)}>{appActions}</Popup>}
    {settingsOpen && <Settings user={user} beforeSensitiveChange={beforeSensitiveChange} onClose={() => setSettingsOpen(false)} />}
    {accountMenu && <AccountSwitcher anchor={accountMenu} close={() => setAccountMenu(null)} change={changeAccount} />}
    {folderDialog && <FolderDialog state={folderDialog} onClose={() => setFolderDialog(null)}
      onSave={async (name,storage) => { if (folderDialog.kind === "create") await createFolder(name,storage); else await renameFolder(folderDialog.folder.id, name); await queryClient.invalidateQueries({ queryKey: ["user", user.id, "folders"] }); }}
      onDelete={async folder => { await deleteFolder(folder.id); if (scope.folderId === folder.id) setScope({ kind: "trash" }); await queryClient.invalidateQueries(); }} />}
    {copyCloud && <CopyToCloudDialog note={copyCloud} userId={user.id} folders={folders.data ?? []} close={() => setCopyCloud(null)}
      open={noteId => { setCopyCloud(null); navigate(`/notes/${noteId}`); }}
      copied={() => { void queryClient.invalidateQueries({ queryKey: ["user", user.id, "notes"] }); void queryClient.invalidateQueries({ queryKey: ["user", user.id, "folders"] }); }} />}
    {localPanel && <LocalDataPanel folders={folders.data ?? []} noteId={localPanel.noteId} close={()=>setLocalPanel(null)} />}
    {infoNote && <NoteInfo userId={user.id} note={infoNote.note} folder={folders.data?.find(folder => folder.id === infoNote.note.folderId)} localContent={() => queues.current.get(infoNote.note.id)?.localContent()} anchor={infoNote.anchor} close={() => setInfoNote(null)} />}
    {exportNote && <ExportPopup {...exportNote} localContent={id => queues.current.get(id)?.localContent()} close={() => setExportNote(null)} />}
    {noteMenu && <Popup anchor={noteMenu.anchor} title={noteMenu.note.title || t("未命名笔记")} hideTitle close={() => setNoteMenu(null)} back={moveMenu ? () => setMoveMenu(false) : undefined}>
      {noteMenu.note.deletedAt ? <><button onClick={() => { setInfoNote({ note: noteMenu.note, anchor: noteMenu.anchor }); setNoteMenu(null); }}>{t("笔记信息")}</button><button disabled={menuBusy} onClick={() => void manageNote("restore")}>{t("恢复笔记")}</button><hr /><button className="danger" disabled={menuBusy} onClick={() => void manageNote("permanent")}>{t("永久删除…")}</button></> : moveMenu ? folders.data?.filter(folder=>folder.storage===noteMenu.note.storage).map(folder => <button key={folder.id} disabled={menuBusy} aria-pressed={folder.id === noteMenu.note.folderId} onClick={() => void manageNote({ folder_id: folder.id })}>{folder.name}</button>) : <>
        <button disabled={menuBusy} onClick={() => void manageNote({ pinned: !noteMenu.note.pinned })}>{noteMenu.note.pinned ? t("取消置顶") : t("置顶")}</button>
        <button disabled={menuBusy} onClick={() => void manageNote({ starred: !noteMenu.note.starred })}>{noteMenu.note.starred ? t("取消星标") : t("加星标")}</button>
        <button aria-haspopup="true" disabled={menuBusy} onClick={() => setMoveMenu(true)}>{t("移动到文件夹 ›")}</button>
        <button onClick={() => { setInfoNote({ note: noteMenu.note, anchor: noteMenu.anchor }); setNoteMenu(null); }}>{t("笔记信息")}</button>
        {noteMenu.note.storage==="local" && <CopyToCloudItem note={noteMenu.note} busy={menuBusy} start={() => { setCopyCloud(noteMenu.note); setNoteMenu(null); }} />}
        {selectedId === noteMenu.note.id && <button onClick={() => { if(noteMenu.note.storage==="local")window.dispatchEvent(new Event("uranus-local-history"));else setVersionsOpen(true); setNoteMenu(null); }}>{t("版本历史")}</button>}
        <button onClick={async () => {
          try {
            const note = await getNote(noteMenu.note.id); const content=note.storage==="local" ? localControllers.get(note.id)?.queue?.getUnsaved()?.content ?? (await localDatabase.read(note.id))?.content : queues.current.get(note.id)?.localContent() ?? note.content;if(!content)throw new Error(t("此浏览器没有该笔记的本机内容"));
            const url = URL.createObjectURL(new Blob([toMarkdown(content)], { type: "text/markdown;charset=utf-8" }));
            const link = document.createElement("a"); link.href = url; link.download = safeFileName(validateAndDeriveContent(content).title, `uranus-note-${note.id}`) + ".md"; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
            setNoteMenu(null); setNotice(t("已导出 Markdown；图片和文件仅保留相对路径，未包含附件字节。样式转换不保证往返无损。"));
          } catch (error) { setNotice(t("导出失败：{0}", (error as Error).message)); }
        }}>{t("导出 Markdown")}</button>
        <button onClick={() => { if(noteMenu.note.storage==="local"){setLocalPanel({noteId:noteMenu.note.id});setNoteMenu(null);return;}setExportNote({ noteId: noteMenu.note.id, folderId: noteMenu.note.folderId, anchor: noteMenu.anchor }); setNoteMenu(null); }}>{t("导出 ZIP（含附件）")}</button>
        {selectedId === noteMenu.note.id && <button onClick={() => { setNoteMenu(null); window.dispatchEvent(new Event("uranus-print-note")); }}>{t("打印 / 保存为 PDF")}</button>}
        <hr /><button className="danger" disabled={menuBusy} onClick={() => void manageNote("delete")}>{t("移入最近删除")}</button>
      </>}
      {noteMenu.workspace && !moveMenu && <><hr />{appActions}</>}
    </Popup>}
  </main>;
}

// The summary of a local note is read from this browser's own copy and never uploaded.
function LocalRowSummary({ note }: { note: NoteListItem }) {
  const summary = useLocalSummary(note.id);
  if (note.searchMatch) return <p><SearchSnippet match={note.searchMatch} /></p>;
  if (summary === undefined) return <p />;
  if (summary === null) return <p>{t("此浏览器没有本机内容")}</p>;
  if (!summary.text.trim()) return note.title ? null : <p>{t("暂无内容")}</p>;
  return <p>{summary.text}</p>;
}

// Copying needs the body, which exists in this browser or not at all (plan_v14 §4.1). The same
// stored summary the list uses tells whether it is here; it is never sent anywhere.
function CopyToCloudItem({ note, busy, start }: { note: NoteListItem; busy: boolean; start: () => void }) {
  useLocale();
  const summary = useLocalSummary(note.id), absent = summary === null;
  return <button disabled={busy || absent} title={absent ? t("此浏览器没有该笔记的本机正文，无法复制") : undefined} onClick={start}>
    {t("复制到云端笔记本…")}{absent && <small>{t("此浏览器没有该笔记的本机正文，无法复制")}</small>}
  </button>;
}

function SearchSnippet({ match }: { match: NonNullable<NoteListItem["searchMatch"]> }) {
  useLocale();
  const points = Array.from(match.text);
  const valid = match.normalized === true && match.ranges.every(([start, end], i) => Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end > start && end <= points.length && (i === 0 || start >= match.ranges[i - 1]![1]));
  const parts: React.ReactNode[] = []; let cursor = 0;
  if (valid) for (const [start, end] of match.ranges) { parts.push(points.slice(cursor, start).join(""), <mark key={start}>{points.slice(start, end).join("")}</mark>); cursor = end; }
  parts.push(points.slice(cursor).join(""));
  return <>{match.source === "title" ? t("标题") : t("正文")}：{match.before ? "…" : ""}{parts}{match.after ? "…" : ""}</>;
}

function ScopeButton({ active, icon, label, onClick, ariaLabel }: { active: boolean; icon: React.ReactNode; label: string; onClick: () => void; ariaLabel?: string | undefined }) {
  useLocale();
  return <button className={`scope-button ${active ? "active" : ""}`} aria-label={ariaLabel} onClick={onClick}>{icon}<span>{label}</span></button>;
}
