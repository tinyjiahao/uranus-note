import { useEffect, useSyncExternalStore } from "react";
import { localDatabase } from "./runtime";
import { onIdentityChange } from "../state/identity";

export type LocalSummary = { text: string };
type Reader = (noteIds: number[]) => Promise<Array<LocalSummary | null>>;

/** Summaries exist only in this browser and only for display: they are derived
 * from local bodies, never uploaded and never stored with the note. The local
 * database keeps each one beside its body, so a page load reads summaries
 * instead of bodies. `undefined` means not read yet; `null` means this browser
 * has no local body for the note. */
export function createLocalSummaries(read: Reader) {
  const entries = new Map<number, LocalSummary | null>();
  const loading = new Set<number>();
  const listeners = new Set<() => void>();
  let queue: number[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  const notify = () => { for (const listener of listeners) listener(); };
  const flush = async (ids: number[]) => {
    const started = generation;
    try {
      const docs = await read(ids);
      if (started !== generation) return;
      docs.forEach((doc, index) => { const id = ids[index]!; entries.set(id, doc ?? null); });
    } catch { /* A locked identity or an unavailable database leaves the rows without a summary. */ }
    finally { for (const id of ids) loading.delete(id); notify(); }
  };
  const request = (noteId: number) => {
    if (entries.has(noteId) || loading.has(noteId)) return;
    loading.add(noteId); queue.push(noteId);
    timer ??= setTimeout(() => { const ids = queue; queue = []; timer = undefined; void flush(ids); }, 0);
  };
  return {
    request,
    get: (noteId: number) => entries.get(noteId),
    invalidate(noteId: number) { if (entries.delete(noteId)) notify(); },
    clear() { generation++; if (!entries.size) return; entries.clear(); notify(); },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

const summaries = createLocalSummaries(ids => localDatabase.summaries(ids));
onIdentityChange(() => summaries.clear());
if (typeof window !== "undefined") window.addEventListener("uranus-local-saved", event => {
  const noteId = Number((event as CustomEvent<{ noteId?: unknown }>).detail?.noteId);
  if (Number.isSafeInteger(noteId)) summaries.invalidate(noteId);
});

export function useLocalSummary(noteId: number) {
  const summary = useSyncExternalStore(summaries.subscribe, () => summaries.get(noteId));
  useEffect(() => { summaries.request(noteId); }, [noteId, summary]);
  return summary;
}
