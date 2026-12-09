import { type ContentSchemaVersion } from "./schemaVersion";
export type ContentNode = {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>;
  content?: ContentNode[];
};

export type NoteListItem = {
  storage: import("./localNotes").NoteStorage;
  searchMatch?: { source: "title" | "body"; text: string; ranges: [number, number][]; normalized: true; before?: boolean; after?: boolean };
  id: number;
  folderId: number;
  title: string;
  snippet: string;
  revision: number;
  pinned: boolean;
  starred: boolean;
  deletedAt: number | null;
  createdAt: number;
  updatedAt: number;
  /** First image attachment in document order, when the note has one (V9-02). */
  thumbnailAttachmentId?: string;
};

export type NoteDetail = NoteListItem & {
  content: ContentNode;
  contentSchemaVersion: ContentSchemaVersion;
};

export type FolderDto = {
  storage: import("./localNotes").NoteStorage;
  id: number;
  name: string;
  systemKey: "default" | null;
  noteCount: number;
};

export type PageDto<T> = { items: T[]; page: number; pageSize: number; hasMore: boolean; totalCount?: number };

export type ApiErrorBody = {
  error: { code: string; message: string; requestId: string; latest?: NoteDetail };
};

export type OperationReceipt = {
  operation_id: string;
  note_id: number;
  applied_revision: number;
};

export const EMPTY_CONTENT: ContentNode = { type: "doc", content: [{ type: "paragraph" }] };
export { CURRENT_SCHEMA_VERSION as CONTENT_SCHEMA_VERSION } from "./schemaVersion";

export type StatBucket = { count: number; size: number };
export type NoteStatsDto = {
  attachments: StatBucket & { images: StatBucket; files: StatBucket; historyOnly: StatBucket; awaitingCleanup: StatBucket };
  versions: { count: number; latestAt: number | null };
};
