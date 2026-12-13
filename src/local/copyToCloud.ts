import { controllers as localControllers, localDatabase } from "./runtime";
import { createNoteWithContent, getNoteMetadata, listFolders, patchNote, removeNote, uploadAttachment, uuidv7 } from "../api/client";
import { prepareCopy, runCopyToCloud, type CopyDeps, type CopyProgress, type CopyResult, type CopySource, type PreparedCopy } from "./copyToRemote";

/** Browser side of the copy in `copyToRemote.ts`: where the local body comes from and which real
 * requests stand behind the flow. This is the only module that hands a local body to the cloud API,
 * and it does so only for a task the user confirmed in the copy dialog. */

/** Saves the note first, exactly as a manual save would, so the copy carries the latest edits made in
 * this tab. Edits still unsaved in other tabs are not part of it. A save that cannot complete stops
 * here, before anything is sent. */
export async function loadCopySource(noteId: number): Promise<CopySource | undefined> {
  await localControllers.get(noteId)?.persist();
  const source = await localDatabase.copySource(noteId);
  return source && { content: source.document.content, contentSchemaVersion: source.document.contentSchemaVersion, attachments: source.attachments };
}

/** What the confirmation dialog shows before the user agrees to anything. Reads this browser only. */
export async function previewCopy(noteId: number): Promise<PreparedCopy> {
  return prepareCopy(await loadCopySource(noteId));
}

const deps: CopyDeps = {
  load: loadCopySource,
  target: async folderId => (await listFolders()).find(folder => folder.id === folderId)?.storage,
  create: async ({ folderId, content, operationId, signal }) => {
    const note = await createNoteWithContent(folderId, content as Record<string, unknown>, operationId, signal);
    return { id: note.id, revision: note.revision };
  },
  upload: ({ noteId, file, operationId, signal }) => uploadAttachment(noteId, file, { operationId, signal }),
  write: async ({ noteId, revision, content, operationId, signal }) => {
    const result = await patchNote(noteId, revision, { content: content as Record<string, unknown> }, false, operationId, signal);
    return { revision: result.applied_revision };
  },
  // Read straight from the server: a cached copy of what this task just created would confirm nothing.
  read: (noteId, signal) => getNoteMetadata(noteId, signal),
  trash: ({ noteId, revision, signal }) => removeNote(noteId, revision, signal).then(() => undefined),
  newId: () => uuidv7(),
  wait: ms => new Promise(resolve => { setTimeout(resolve, ms); }),
};

export const copyToCloud = (noteId: number, folderId: number, signal: AbortSignal, onProgress: (progress: CopyProgress) => void): Promise<CopyResult> =>
  runCopyToCloud({ noteId, folderId }, deps, { signal, onProgress });
