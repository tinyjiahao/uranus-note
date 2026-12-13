import { isMagicValid, MAX_FILE_BYTES, MIME_EXTENSIONS } from "../../shared/files";
import type { ContentNode, NoteDetail } from "../../shared/dto";
import { projectLocalTitle } from "../../shared/localNotes";
import { localSummary } from "../../shared/localSummary";
import { validateAndDeriveContent } from "../../shared/content";
import { releaseBinaryBuffer } from "../../shared/binary";
import { CURRENT_SCHEMA_VERSION } from "../../shared/schemaVersion";

export const LOCAL_DATABASE = "uranus-local-content";
export const LOCAL_DATABASE_VERSION = 2;
export type LocalIdentity = { userId: string; epoch: number; expiresAt: number };
export type Lease = { userId: string; noteId: number; tabId: string; token: number; expiresAt: number; generation: number };
export type FieldIntent = { sequence: number; value: string | number | boolean };
export type LocalMetadata = Pick<NoteDetail,"id" | "folderId" | "title" | "pinned" | "starred" | "revision" | "updatedAt" | "deletedAt">;
export type LocalDocument = {
  sourceMetadata?: LocalMetadata;
  userId: string; noteId: number; content: ContentNode; contentSchemaVersion: number; title: string;
  localRevision: number; editSequence: number; updatedAt: number; serverRevision: number;
  pendingSequence: number; acknowledgedSequence: number; needsTouch: number;
  fields: Record<string, FieldIntent>; flight?: { operationId: string; payload: Record<string, unknown>; fields: Record<string, FieldIntent>; touchSequence: number; token: number };
};
export type LocalAttachment = { userId:string; id:string; noteId:number; preparationId?:string; fileName:string; mime:string; size:number; blob:Blob; createdAt:number; unreferencedAt:number | null };
export type SnapshotLock = { userId:string; id:"snapshot"; owner:string; generation:string; expiresAt:number };
/** Display-only text derived from a body. Never archived: a restore derives it again. */
export type LocalSummaryRecord = { userId: string; noteId: number; text: string };
export type LocalVersion = {userId:string;id:string;noteId:number;content:ContentNode;contentSchemaVersion:number;title:string;createdAt:number;editSequence:number};
export type Recovery = {userId:string;id:string;noteId:number;epoch:number;editSequence:number;localRevision:number;generation:number;content:ContentNode;createdAt:number};
export type StoreName = typeof stores[number];
type Barrier = { userId: string; noteId: number; generation: number; deleted: boolean; operationId?: string; jobId?: string };
export type Preparation = { userId: string; id: string; payload: Readonly<{ operation_id: string; folder_id: number; title: string }>; content: ContentNode; contentSchemaVersion: number; createdAt: number; noteId?: number; revision?: number };
const stores = ["documents", "metadata", "leases", "barriers", "preparations", "versions", "attachments", "recovery", "batches", "locks", "summaries"] as const;
const request = <T>(req: IDBRequest<T>) => new Promise<T>((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
export class LocalStoreError extends Error { constructor(public code: string) { super(code); } }

/** Authority is checked at transaction start, after reads and before commit.
 * All async work inside transactions is IDB-only. No network or Blob decoding. */
export class LocalDatabase {
  private connection: IDBDatabase | undefined;
  private opening: Promise<IDBDatabase> | undefined;
  private stopped = false;
  private activeTransactions=new Set<IDBTransaction>();
  abortTransactions(){for(const tx of this.activeTransactions)try{tx.abort();}catch{}}
  constructor(private identity: () => LocalIdentity | null, private notify: (code: string) => void = () => {}) {}
  private account(expected?: LocalIdentity) {
    const current = this.identity();
    if (!current || current.expiresAt <= Date.now() || expected && (current.userId !== expected.userId || current.epoch !== expected.epoch)) throw new LocalStoreError("LOCAL_IDENTITY_LOCKED");
    if (this.stopped) throw new LocalStoreError("LOCAL_DATABASE_UPGRADE");
    return { ...current };
  }
  assertActive(){this.account();}
  /** Pin a multi-step workflow to the identity that started it, including gaps
   * spent hashing or reading Blobs between otherwise valid transactions. */
  scoped():LocalDatabase {
    const expected=this.account(),check=()=>{this.account(expected);};
    return new Proxy(this,{get:(target,key)=>{
      const member=Reflect.get(target,key);if(typeof member!=="function")return member;
      return (...args:unknown[])=>{
        check();const result=Reflect.apply(member,target,args);
        if(result && typeof result[Symbol.asyncIterator]==="function")return (async function*(){
          const iterator=result[Symbol.asyncIterator]();
          try{for(;;){check();const next=await iterator.next();check();if(next.done)return;yield next.value;}}
          finally{await iterator.return?.();}
        })();
        if(result && typeof result.then==="function")return result.then((value:unknown)=>{check();return value;});
        check();return result;
      };
    }});
  }
  async open() {
    this.account();
    if (this.connection) return this.connection;
    if (!this.opening) this.opening = new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(LOCAL_DATABASE, LOCAL_DATABASE_VERSION);
      req.onupgradeneeded = event => {
        // Append-only schema changes: never clear or recreate existing stores.
        const db = req.result;
        for (const name of stores) if (!db.objectStoreNames.contains(name)) {
          const keyPath = ["documents", "metadata", "leases", "barriers", "summaries"].includes(name) ? ["userId", "noteId"] : ["userId", "id"];
          const store = db.createObjectStore(name, { keyPath });
          store.createIndex("user", "userId");
          if (["versions", "attachments", "recovery"].includes(name)) store.createIndex("note", ["userId", "noteId"]);
        }
        if (event.oldVersion < 2) this.backfillSummaries(req);
      };
      let blocked=false;
      req.onblocked = () => {blocked=true;this.opening=undefined;this.notify("LOCAL_DATABASE_BLOCKED");reject(new LocalStoreError("LOCAL_DATABASE_BLOCKED"));};
      req.onerror = () => { this.opening = undefined; reject(req.error); };
      req.onsuccess = () => {
        const db = req.result;if(blocked){db.close();return;}
        db.onversionchange = () => { this.stopped = true;this.abortTransactions();this.notify("LOCAL_DATABASE_UPGRADE");db.close();this.connection=undefined; };
        this.connection = db; resolve(db);
      };
    });
    return this.opening;
  }
  close() { this.connection?.close(); this.connection = undefined; this.opening = undefined; }
  /** Version 2 stores a summary beside every body. A summary is derived display
   * data: a body IDB cannot read or a record it refuses to write is skipped and
   * derived from its body when read, so neither aborts or rolls back the upgrade. */
  private backfillSummaries(req: IDBOpenDBRequest) {
    const tx = req.transaction!;
    const cursor = tx.objectStore("documents").openCursor();
    cursor.onerror = event => event.preventDefault();
    cursor.onsuccess = () => {
      const row = cursor.result;
      if (!row) return;
      const doc = row.value as LocalDocument;
      try {
        if (doc?.content) {
          const put = tx.objectStore("summaries").put({ userId: doc.userId, noteId: doc.noteId, text: localSummary(doc.content) });
          put.onerror = event => event.preventDefault();
        }
      } catch { /* Left to the read-time fallback. */ }
      try { row.continue(); } catch { /* The transaction already ended. */ }
    };
  }
  private putSummary(tx: IDBTransaction, who: LocalIdentity, noteId: number, content: ContentNode) {
    const record: LocalSummaryRecord = { userId: who.userId, noteId, text: localSummary(content) };
    return request(tx.objectStore("summaries").put(record));
  }
  private async transaction<T>(mode: IDBTransactionMode, fn: (tx: IDBTransaction, who: LocalIdentity) => Promise<T>): Promise<T> {
    const who = this.account(), db = await this.open(); this.account(who);
    const tx = db.transaction([...stores], mode);this.activeTransactions.add(tx);
    const done = new Promise<void>((resolve,reject) => { tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error ?? new LocalStoreError("LOCAL_TRANSACTION_ABORTED")); tx.onerror = () => {}; });
    try {
      const result = await fn(tx,who); this.account(who);
      await done; this.account(who); return result;
    } catch (error) { try { tx.abort(); } catch { /* Already committed/aborted. */ } await done.catch(() => {}); throw error; } finally {this.activeTransactions.delete(tx);}
  }
  private async check(tx: IDBTransaction, who: LocalIdentity, lease: Lease) {
    if (lease.userId !== who.userId) throw new LocalStoreError("LOCAL_IDENTITY_LOCKED");
    const key = [who.userId,lease.noteId];
    const current = await request<Lease | undefined>(tx.objectStore("leases").get(key));
    const barrier = await request<Barrier | undefined>(tx.objectStore("barriers").get(key));
    const lock = await request<{ expiresAt: number } | undefined>(tx.objectStore("locks").get([who.userId,"snapshot"]));
    this.account(who);
    if (barrier?.deleted || (barrier?.generation ?? 0) !== lease.generation) throw new LocalStoreError("LOCAL_DELETE_BARRIER");
    if (lock && lock.expiresAt > Date.now()) throw new LocalStoreError("LOCAL_SNAPSHOT_LOCKED");
    if (!current || current.token !== lease.token || current.tabId !== lease.tabId || current.expiresAt <= Date.now()) throw new LocalStoreError("LOCAL_LEASE_LOST");
  }
  async lease(noteId: number, tabId: string, takeover = false): Promise<Lease> {
    return this.transaction("readwrite",async (tx,who) => {
      const key = [who.userId,noteId], store = tx.objectStore("leases");
      const old = await request<Lease | undefined>(store.get(key));
      const barrier = await request<Barrier | undefined>(tx.objectStore("barriers").get(key));
      const lock = await request<{ expiresAt: number } | undefined>(tx.objectStore("locks").get([who.userId,"snapshot"]));
      if (lock && lock.expiresAt > Date.now()) throw new LocalStoreError("LOCAL_SNAPSHOT_LOCKED");
      if (barrier?.deleted) throw new LocalStoreError("LOCAL_DELETE_BARRIER");
      if (old && old.expiresAt > Date.now() && old.tabId !== tabId && !takeover) throw new LocalStoreError("LOCAL_NOTE_BUSY");
      const current: Lease = { userId: who.userId,noteId,tabId,token: old && old.tabId === tabId && old.expiresAt > Date.now() && !takeover ? old.token : (old?.token ?? 0)+1,expiresAt: Date.now()+30000,generation: barrier?.generation ?? 0 };
      await request(store.put(current)); return current;
    });
  }
  async read(noteId: number): Promise<LocalDocument | undefined> {
    return this.transaction("readonly",(tx,who) => request(tx.objectStore("documents").get([who.userId,noteId])));
  }
  /** One consistent view of a body and the attachment records its current content references, for a
   * user-requested copy to the cloud (plan_v14). Read-only: the copy never writes this database.
   * A referenced record that is gone is reported as `undefined` rather than failing the read. */
  async copySource(noteId: number) {
    return this.transaction("readonly", async (tx, who) => {
      const document = await request<LocalDocument | undefined>(tx.objectStore("documents").get([who.userId, noteId]));
      if (!document) return undefined;
      const attachments = new Map<string, LocalAttachment | undefined>();
      const visit = async (node: ContentNode): Promise<void> => {
        if (["image", "inlineImage", "fileAttachment", "inlineFile"].includes(node.type ?? "")) {
          const id = String(node.attrs?.attachmentId ?? "");
          if (!attachments.has(id)) attachments.set(id, await request<LocalAttachment | undefined>(tx.objectStore("attachments").get([who.userId, id])));
        }
        for (const child of node.content ?? []) await visit(child);
      };
      await visit(document.content);
      return { document, attachments };
    });
  }
  /** The list reads stored summaries and opens a body only when it has none. */
  async summaries(noteIds: number[]): Promise<Array<{ text: string } | null>> {
    return this.transaction("readonly", async (tx, who) => {
      const stored = await Promise.all(noteIds.map(noteId => request<LocalSummaryRecord | undefined>(tx.objectStore("summaries").get([who.userId, noteId]))));
      const bodies = new Map(await Promise.all(noteIds.filter((_, index) => !stored[index]).map(async noteId => {
        const doc = await request<LocalDocument | undefined>(tx.objectStore("documents").get([who.userId, noteId])); return [noteId, doc] as const;
      })));
      return stored.map((row, index) => {
        if (row) return { text: row.text };
        const doc = bodies.get(noteIds[index]!);
        return doc ? { text: localSummary(doc.content) } : null;
      });
    });
  }
  async prepare(id: string, folderId: number, content: ContentNode, attachments:Array<{id:string;file:File}>=[]): Promise<Preparation> {
    const expected=this.account();
    for(const {id:attachmentId,file} of attachments){if(!/^local-[a-zA-Z0-9_-]+$/.test(attachmentId) || file.size>MAX_FILE_BYTES || !Object.hasOwn(MIME_EXTENSIONS,file.type) || !file.name || file.name.length>255 || /[\p{Cc}\\/]/u.test(file.name) || !isMagicValid(file.type,new Uint8Array(await file.arrayBuffer())))throw new LocalStoreError("LOCAL_ATTACHMENT_INVALID");this.account(expected);}
    const projection = projectLocalTitle(content);
    validateAndDeriveContent(projection.content,CURRENT_SCHEMA_VERSION);
    return this.transaction("readwrite",async (tx,who) => {
      await this.unlocked(tx,who);
      const store = tx.objectStore("preparations");
      const old = await request<Preparation | undefined>(store.get([who.userId,id]));
      const payload = { operation_id:id,folder_id:folderId,title:projection.title };
      if (old) {
        if (JSON.stringify(old.payload) !== JSON.stringify(payload) || JSON.stringify(old.content) !== JSON.stringify(projection.content)) throw new LocalStoreError("LOCAL_OPERATION_PAYLOAD_CHANGED");
        return old;
      }
      this.account(expected);
      const record: Preparation = {userId:who.userId,id,payload,content:projection.content,contentSchemaVersion:CURRENT_SCHEMA_VERSION,createdAt:Date.now()};
      for(const {id:attachmentId,file} of attachments)await request(tx.objectStore("attachments").add({userId:who.userId,id:attachmentId,noteId:0,preparationId:id,fileName:file.name,mime:file.type,size:file.size,blob:new Blob([file],{type:file.type}),createdAt:Date.now(),unreferencedAt:null} satisfies LocalAttachment));
      await request(store.add(record)); return record;
    });
  }
  async finishCreation(id: string, noteId: number, revision: number) {
    return this.transaction("readwrite",async (tx,who) => {
      await this.unlocked(tx,who);
      const store = tx.objectStore("preparations"), prep = await request<Preparation | undefined>(store.get([who.userId,id]));
      if (!prep || prep.noteId && prep.noteId !== noteId) throw new LocalStoreError("LOCAL_CREATION_MISMATCH");
      const barrier = await request<Barrier | undefined>(tx.objectStore("barriers").get([who.userId,noteId]));
      if (barrier?.deleted) throw new LocalStoreError("LOCAL_DELETE_BARRIER");
      if (prep.noteId) return; // Fixed receipt already committed; never overwrite later edits.
      const record: LocalDocument = { userId:who.userId,noteId,content:prep.content,contentSchemaVersion:prep.contentSchemaVersion,title:prep.payload.title,sourceMetadata:{id:noteId,folderId:prep.payload.folder_id,title:prep.payload.title,pinned:false,starred:false,revision,updatedAt:Date.now(),deletedAt:null},localRevision:1,editSequence:0,updatedAt:Date.now(),serverRevision:revision,pendingSequence:0,acknowledgedSequence:0,needsTouch:0,fields:{} };
      const attached = await request<LocalAttachment[]>(tx.objectStore("attachments").index("note").getAll([who.userId,0]));
      for (const item of attached) if (item.preparationId===id) { item.noteId=noteId; delete item.preparationId; await request(tx.objectStore("attachments").put(item)); }
      await this.references(tx,who,noteId,record.content);
      await request(tx.objectStore("documents").add(record));
      await request(store.put({...prep,noteId,revision}));
      await this.putSummary(tx,who,noteId,record.content);
    });
  }
  async save(lease: Lease, expectedRevision: number, editSequence: number, content: ContentNode) {
    const projection = projectLocalTitle(content); validateAndDeriveContent(projection.content,CURRENT_SCHEMA_VERSION);
    return this.transaction("readwrite",async (tx,who) => {
      await this.check(tx,who,lease);
      const store = tx.objectStore("documents"), note = await request<LocalDocument | undefined>(store.get([who.userId,lease.noteId]));
      if (!note) throw new LocalStoreError("LOCAL_CONTENT_MISSING");
      if (note.contentSchemaVersion > CURRENT_SCHEMA_VERSION) throw new LocalStoreError("LOCAL_SCHEMA_UNSUPPORTED");
      if (note.localRevision !== expectedRevision || editSequence <= note.editSequence) throw new LocalStoreError("LOCAL_REVISION_CONFLICT");
      note.localRevision++; note.editSequence = editSequence; note.content = projection.content;
      note.contentSchemaVersion = CURRENT_SCHEMA_VERSION; note.updatedAt = Date.now(); note.needsTouch = editSequence;
      if (note.title !== projection.title) { note.title = projection.title; note.pendingSequence++; note.fields.title = {sequence:note.pendingSequence,value:projection.title}; }
      await this.references(tx,who,note.noteId,note.content);
      await this.check(tx,who,lease); await request(store.put(note)); await this.putSummary(tx,who,note.noteId,note.content); return note;
    });
  }
  async history(noteId: number) {
    return this.transaction("readonly",async (tx,who) => {
      const records = await request<Array<{userId:string;id:string;noteId:number;content:ContentNode;contentSchemaVersion:number;title:string;createdAt:number;editSequence:number}>>(tx.objectStore("versions").index("note").getAll([who.userId,noteId]));
      return records.sort((a,b) => b.createdAt-a.createdAt || b.id.localeCompare(a.id));
    });
  }
  async snapshot(lease: Lease, id: string, manual = false) {
    return this.transaction("readwrite",async (tx,who) => {
      await this.check(tx,who,lease);
      const note = await request<LocalDocument | undefined>(tx.objectStore("documents").get([who.userId,lease.noteId]));
      if (!note) throw new LocalStoreError("LOCAL_CONTENT_MISSING");
      const store = tx.objectStore("versions"), versions = await request<Array<{id:string;createdAt:number;editSequence:number}>>(store.index("note").getAll([who.userId,lease.noteId]));
      versions.sort((a,b)=>b.createdAt-a.createdAt || b.id.localeCompare(a.id));
      if (!manual && versions[0] && (versions[0].editSequence === note.editSequence || Date.now()-versions[0].createdAt<300000)) return;
      await request(store.add({userId:who.userId,id,noteId:lease.noteId,content:note.content,contentSchemaVersion:note.contentSchemaVersion,title:note.title,createdAt:Date.now(),editSequence:note.editSequence}));
      for (const version of versions.slice(49)) await request(store.delete([who.userId,version.id]));
      await this.references(tx,who,note.noteId,note.content);
    });
  }
  async restore(lease: Lease, versionId: string, protectionId: string, expectedRevision: number) {
    return this.transaction("readwrite",async (tx,who) => {
      await this.check(tx,who,lease);
      const docs = tx.objectStore("documents"), versions = tx.objectStore("versions");
      const note = await request<LocalDocument | undefined>(docs.get([who.userId,lease.noteId]));
      const version = await request<{noteId:number;content:ContentNode;contentSchemaVersion:number} | undefined>(versions.get([who.userId,versionId]));
      if (!note || !version || version.noteId !== note.noteId) throw new LocalStoreError("LOCAL_CONTENT_MISSING");
      if (note.localRevision !== expectedRevision) throw new LocalStoreError("LOCAL_REVISION_CONFLICT");
      validateAndDeriveContent(version.content,version.contentSchemaVersion);
      const title = projectLocalTitle(version.content);
      await request(versions.add({userId:who.userId,id:protectionId,noteId:note.noteId,content:note.content,contentSchemaVersion:note.contentSchemaVersion,title:note.title,createdAt:Date.now(),editSequence:note.editSequence}));
      note.content=title.content; note.contentSchemaVersion=version.contentSchemaVersion; note.localRevision++; note.editSequence++; note.updatedAt=Date.now(); note.needsTouch=note.editSequence;
      if (note.title !== title.title) { note.title=title.title; note.pendingSequence++; note.fields.title={sequence:note.pendingSequence,value:title.title}; }
      await request(docs.put(note)); await this.putSummary(tx,who,note.noteId,note.content);
      const all = await request<Array<{id:string;createdAt:number}>>(versions.index("note").getAll([who.userId,note.noteId]));
      all.sort((a,b)=>b.createdAt-a.createdAt || b.id.localeCompare(a.id));
      // The just-created protection snapshot is retained even on clock ties.
      const rest = all.filter(item=>item.id !== protectionId);
      for (const item of rest.slice(49)) await request(versions.delete([who.userId,item.id]));
      await this.references(tx,who,note.noteId,note.content);
      return note;
    });
  }
  async rememberMetadata(lease:Lease, metadata:LocalMetadata) {
    return this.transaction("readwrite",async(tx,who)=>{
      await this.check(tx,who,lease);
      if(metadata.id!==lease.noteId)throw new LocalStoreError("LOCAL_RECEIPT_MISMATCH");
      const store=tx.objectStore("documents"),note=await request<LocalDocument | undefined>(store.get([who.userId,lease.noteId]));
      if(!note || (note.sourceMetadata?.revision ?? 0)>metadata.revision)return;
      const {id,folderId,title,pinned,starred,revision,updatedAt,deletedAt}=metadata;
      note.sourceMetadata={id,folderId,title,pinned,starred,revision,updatedAt,deletedAt};
      // A fresh read cannot settle an unknown in-flight operation.
      if(!note.flight)note.serverRevision=Math.max(note.serverRevision,revision);
      await request(store.put(note));
    });
  }
  async intent(lease: Lease, fields: Partial<Record<"pinned" | "starred" | "folder_id", boolean | number>>) {
    return this.transaction("readwrite",async (tx,who) => {
      await this.check(tx,who,lease);
      let store = tx.objectStore("documents"), note = await request<LocalDocument | undefined>(store.get([who.userId,lease.noteId]));
      if (!note) {store=tx.objectStore("metadata");note=await request<LocalDocument | undefined>(store.get([who.userId,lease.noteId]));}
      if (!note) throw new LocalStoreError("LOCAL_CONTENT_MISSING");
      for (const [key,value] of Object.entries(fields)) { note.pendingSequence++; note.fields[key] = { sequence:note.pendingSequence,value }; }
      await request(store.put(note));
    });
  }
  async prepareSync(lease: Lease, operationId: string, includeTouch: boolean) {
    return this.transaction("readwrite",async (tx,who) => {
      await this.check(tx,who,lease);
      let store = tx.objectStore("documents"), note = await request<LocalDocument | undefined>(store.get([who.userId,lease.noteId]));
      if (!note) {store=tx.objectStore("metadata");note=await request<LocalDocument | undefined>(store.get([who.userId,lease.noteId]));}
      if (!note) throw new LocalStoreError("LOCAL_CONTENT_MISSING");
      if (note.flight) return note.flight; // Takeover resolves exactly this request first.
      const fields = structuredClone(note.fields);
      if (!Object.keys(fields).length && !(includeTouch && note.needsTouch)) return null;
      const payload: Record<string,unknown> = { operation_id:operationId,expected_revision:note.serverRevision };
      for (const [key,intent] of Object.entries(fields)) payload[key] = intent.value;
      if (!Object.keys(fields).length) payload.touch = true;
      note.flight = { operationId,payload,fields,touchSequence:note.needsTouch,token:lease.token };
      await request(store.put(note)); return note.flight;
    });
  }
  async verifyWriter(lease: Lease) { return this.transaction("readonly",(tx,who) => this.check(tx,who,lease)); }
  async acknowledge(lease: Lease, operationId: string, revision: number) {
    return this.transaction("readwrite",async (tx,who) => {
      await this.check(tx,who,lease);
      let store = tx.objectStore("documents"), note = await request<LocalDocument | undefined>(store.get([who.userId,lease.noteId]));
      if (!note) {store=tx.objectStore("metadata");note=await request<LocalDocument | undefined>(store.get([who.userId,lease.noteId]));}
      if (!note?.flight || note.flight.operationId !== operationId) throw new LocalStoreError("LOCAL_RECEIPT_MISMATCH");
      if (!Number.isSafeInteger(revision) || revision < Number(note.flight.payload.expected_revision)+1) throw new LocalStoreError("LOCAL_RECEIPT_MISMATCH");
      for (const [key,field] of Object.entries(note.flight.fields)) {
        if (note.fields[key]?.sequence === field.sequence) delete note.fields[key];
        note.acknowledgedSequence = Math.max(note.acknowledgedSequence,field.sequence);
      }
      if (note.needsTouch <= note.flight.touchSequence) note.needsTouch = 0;
      note.serverRevision = Math.max(note.serverRevision,revision);
      delete note.flight; await request(store.put(note)); return note;
    });
  }
  async revisionConflict(lease: Lease, operationId: string, revision: number) {
    return this.transaction("readwrite",async (tx,who) => {
      await this.check(tx,who,lease);
      let store = tx.objectStore("documents"), note = await request<LocalDocument | undefined>(store.get([who.userId,lease.noteId]));
      if (!note) {store=tx.objectStore("metadata");note=await request<LocalDocument | undefined>(store.get([who.userId,lease.noteId]));}
      if (!note?.flight || note.flight.operationId !== operationId) throw new LocalStoreError("LOCAL_RECEIPT_MISMATCH");
      if (!Number.isSafeInteger(revision) || revision < 1) throw new LocalStoreError("LOCAL_RECEIPT_MISMATCH");
      note.serverRevision = Math.max(note.serverRevision,revision); delete note.flight;
      await request(store.put(note));
    });
  }
  async barrier(noteId: number, operationId: string, snapshot?:SnapshotLock) {
    return this.transaction("readwrite",async (tx,who) => {
      const key = [who.userId,noteId], store = tx.objectStore("barriers");
      const lock = await request<{ expiresAt:number } | undefined>(tx.objectStore("locks").get([who.userId,"snapshot"]));
      if (lock && lock.expiresAt > Date.now() && !snapshot) throw new LocalStoreError("LOCAL_SNAPSHOT_LOCKED");
      if(snapshot)await this.snapshotValid(tx,who,snapshot);
      const active=await request<Lease | undefined>(tx.objectStore("leases").get(key));
      if(active && active.expiresAt>Date.now() && active.tabId!==snapshot?.owner) throw new LocalStoreError("LOCAL_NOTE_BUSY");
      const old = await request<Barrier | undefined>(store.get(key));
      if (old?.deleted && old.operationId === operationId) return old;
      const record: Barrier = {userId:who.userId,noteId,generation:(old?.generation ?? 0)+1,deleted:true,operationId};
      await request(store.put(record));
      const lease = await request<Lease | undefined>(tx.objectStore("leases").get(key));
      if (lease) await request(tx.objectStore("leases").put({...lease,expiresAt:0,token:lease.token+1}));
      return record;
    });
  }
  private async unlocked(tx:IDBTransaction, who:LocalIdentity) {
    const lock=await request<SnapshotLock | undefined>(tx.objectStore("locks").get([who.userId,"snapshot"]));
    if (lock && lock.expiresAt>Date.now()) throw new LocalStoreError("LOCAL_SNAPSHOT_LOCKED");
  }
  private async references(tx:IDBTransaction, who:LocalIdentity, noteId:number, content:ContentNode) {
    const ids=new Set<string>(),attachments=new Map<string,LocalAttachment>();
    const check=async(node:ContentNode):Promise<void>=>{
      if (["image","inlineImage","fileAttachment","inlineFile"].includes(node.type ?? "")) {
        const id=String(node.attrs?.attachmentId ?? "");
        const item=attachments.get(id) ?? await request<LocalAttachment | undefined>(tx.objectStore("attachments").get([who.userId,id]));
        if(item)attachments.set(id,item);
        if (!item || item.noteId!==noteId || !id.startsWith("local-")) throw new LocalStoreError("LOCAL_ATTACHMENT_MISSING");
        if (node.type?.includes("File") || node.type==="fileAttachment") {
          if (node.attrs?.fileName!==item.fileName || node.attrs?.mime!==item.mime || node.attrs?.size!==item.size) throw new LocalStoreError("LOCAL_ATTACHMENT_METADATA");
        } else if (!item.mime.startsWith("image/")) throw new LocalStoreError("LOCAL_ATTACHMENT_METADATA");
        ids.add(id);
      }
      for (const child of node.content ?? []) await check(child);
    };
    await check(content);
    // Read one retained snapshot at a time and reuse Blob metadata. Loading all
    // 50 near-limit documents on every keystroke needlessly duplicates memory.
    for(const name of ["versions","recovery"] as const){
      const req=tx.objectStore(name).index("note").openCursor(IDBKeyRange.only([who.userId,noteId]));
      let cursor=await request(req);
      while(cursor){await check(cursor.value.content);const pending=request(req);cursor.continue();cursor=await pending;}
    }
    const rows=await request<LocalAttachment[]>(tx.objectStore("attachments").index("note").getAll([who.userId,noteId]));
    for (const row of rows) {
      const next=ids.has(row.id) ? null : row.unreferencedAt ?? Date.now();
      if (next!==row.unreferencedAt) await request(tx.objectStore("attachments").put({...row,unreferencedAt:next}));
    }
  }
  async release(lease:Lease) {
    return this.transaction("readwrite",async(tx,who)=>{
      const store=tx.objectStore("leases"), current=await request<Lease | undefined>(store.get([who.userId,lease.noteId]));
      if (current?.tabId===lease.tabId && current.token===lease.token) await request(store.put({...current,expiresAt:0}));
    });
  }
  async attachment(id:string) {
    return this.transaction("readonly",async(tx,who)=>{
      const item=await request<LocalAttachment | undefined>(tx.objectStore("attachments").get([who.userId,id]));
      if (!item) throw new LocalStoreError("LOCAL_ATTACHMENT_MISSING");
      return item;
    });
  }
  async addAttachment(file:Blob, fileName:string, lease?:Lease, preparationId?:string):Promise<LocalAttachment> {
    const who=this.account();
    if (!Object.hasOwn(MIME_EXTENSIONS,file.type) || file.size>MAX_FILE_BYTES || !fileName || fileName.length>255 || /[\p{Cc}\\/]/u.test(fileName)) throw new LocalStoreError("LOCAL_ATTACHMENT_INVALID");
    const bytes=new Uint8Array(await file.arrayBuffer()); this.account(who);
    try{if (!isMagicValid(file.type,bytes)) throw new LocalStoreError("LOCAL_ATTACHMENT_INVALID");}finally{releaseBinaryBuffer(bytes.buffer);}
    return this.transaction("readwrite",async(tx,current)=>{
      this.account(who); await this.unlocked(tx,current);
      if (lease) await this.check(tx,current,lease);
      else if (!preparationId || !await request(tx.objectStore("preparations").get([who.userId,preparationId]))) throw new LocalStoreError("LOCAL_CREATION_MISMATCH");
      const item:LocalAttachment={userId:who.userId,id:"local-"+crypto.randomUUID(),noteId:lease?.noteId ?? 0,...(preparationId?{preparationId}:{}),fileName,mime:file.type,size:file.size,blob:new Blob([file],{type:file.type}),createdAt:Date.now(),unreferencedAt:Date.now()};
      await request(tx.objectStore("attachments").add(item)); return item;
    });
  }
  async collectAttachments(lease:Lease) {
    return this.transaction("readwrite",async(tx,who)=>{
      await this.check(tx,who,lease);
      const doc=await request<LocalDocument | undefined>(tx.objectStore("documents").get([who.userId,lease.noteId]));
      if (!doc) return;
      await this.references(tx,who,lease.noteId,doc.content);
      const rows=await request<LocalAttachment[]>(tx.objectStore("attachments").index("note").getAll([who.userId,lease.noteId]));
      for (const row of rows) if (row.unreferencedAt!==null && row.unreferencedAt<=Date.now()-86400000 && !row.preparationId) await request(tx.objectStore("attachments").delete([who.userId,row.id]));
    });
  }
  async lockSnapshot(owner:string):Promise<SnapshotLock> {
    return this.transaction("readwrite",async(tx,who)=>{
      await this.unlocked(tx,who);
      const leases=await request<Lease[]>(tx.objectStore("leases").index("user").getAll(who.userId));
      if (leases.some(item=>item.expiresAt>Date.now())) throw new LocalStoreError("LOCAL_SNAPSHOT_WRITERS_ACTIVE");
      const lock:SnapshotLock={userId:who.userId,id:"snapshot",owner,generation:crypto.randomUUID(),expiresAt:Date.now()+30000};
      await request(tx.objectStore("locks").put(lock)); return lock;
    });
  }
  private async snapshotValid(tx:IDBTransaction, who:LocalIdentity, lock:SnapshotLock) {
    const current=await request<SnapshotLock | undefined>(tx.objectStore("locks").get([who.userId,"snapshot"]));
    if (lock.userId!==who.userId || current?.generation!==lock.generation || current.expiresAt<=Date.now()) throw new LocalStoreError("LOCAL_SNAPSHOT_LOST");
  }
  async renewSnapshot(lock:SnapshotLock) {
    return this.transaction("readwrite",async(tx,who)=>{ await this.snapshotValid(tx,who,lock); await request(tx.objectStore("locks").put({...lock,expiresAt:Date.now()+30000})); });
  }
  async unlockSnapshot(lock:SnapshotLock) {
    return this.transaction("readwrite",async(tx,who)=>{
      const current=await request<SnapshotLock | undefined>(tx.objectStore("locks").get([who.userId,"snapshot"]));
      if (current?.generation===lock.generation) await request(tx.objectStore("locks").delete([who.userId,"snapshot"]));
    });
  }
  async *scan<T>(name:StoreName, lock?:SnapshotLock):AsyncGenerator<T> {
    let last:IDBValidKey | undefined;
    for (;;) {
      const row=await this.transaction("readonly",async(tx,who)=>{
        if (lock) await this.snapshotValid(tx,who,lock);
        const range=last ? IDBKeyRange.bound(last,[who.userId,[]],true,true) : IDBKeyRange.bound([who.userId],[who.userId,[]],false,true);
        const cursor=await request(tx.objectStore(name).openCursor(range));
        return cursor ? {key:cursor.primaryKey,value:cursor.value as T} : null;
      });
      if (!row) return;
      last=row.key; yield row.value;
    }
  }
  async batchRecord<T>(id:string):Promise<T | undefined> { return this.transaction("readonly",(tx,who)=>request(tx.objectStore("batches").get([who.userId,id]))); }
  async putBatch(record:{id:string;[key:string]:unknown}) {
    return this.transaction("readwrite",async(tx,who)=>{ await this.unlocked(tx,who); await request(tx.objectStore("batches").put({...record,userId:who.userId})); });
  }
  // Only an immutable capture made while this identity was active is accepted.
  // The connection and captured user are retained across forced logout; normal
  // callers cannot use this path to write a document or send metadata.
  captureRecovery(lease:Lease, localRevision:number, editSequence:number, content:ContentNode) {
    const who=this.identity();
    if (!who || lease.userId!==who.userId || !this.connection) throw new LocalStoreError("LOCAL_IDENTITY_LOCKED");
    const captured:Recovery={userId:who.userId,id:crypto.randomUUID(),noteId:lease.noteId,epoch:who.epoch,localRevision,editSequence,generation:lease.generation,content:structuredClone(content),createdAt:Date.now()};
    const connection=this.connection;
    return {record:captured,commit:async()=>{
      const tx=connection.transaction(["recovery","barriers","locks"],"readwrite");
      const done=new Promise<void>((resolve,reject)=>{tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error ?? new LocalStoreError("LOCAL_RECOVERY_FAILED"));tx.onerror=()=>{};});
      try {
        const barrier=await request<Barrier | undefined>(tx.objectStore("barriers").get([captured.userId,captured.noteId]));
        const lock=await request<SnapshotLock | undefined>(tx.objectStore("locks").get([captured.userId,"snapshot"]));
        if (barrier?.deleted || (barrier?.generation ?? 0)!==captured.generation) throw new LocalStoreError("LOCAL_DELETE_BARRIER");
        if (lock && lock.expiresAt>Date.now()) throw new LocalStoreError("LOCAL_SNAPSHOT_LOCKED");
        await request(tx.objectStore("recovery").put(structuredClone(captured))); await done;
      } catch(error) {try{tx.abort();}catch{} await done.catch(()=>{}); throw error;}
    }};
  }
  async cleanup(noteId:number, proof:{operationId:string;jobId:string;status:string;completedAt:number | null;noteId:number}, intentJobId:string) {
    return this.transaction("readwrite",async(tx,who)=>{
      await this.unlocked(tx,who);
      const barrier=await request<Barrier | undefined>(tx.objectStore("barriers").get([who.userId,noteId]));
      if (!barrier?.deleted || barrier.operationId!==proof.operationId || barrier.jobId!==proof.jobId || proof.jobId!==intentJobId || proof.noteId!==noteId || proof.status!=="succeeded" || !proof.completedAt) throw new LocalStoreError("LOCAL_DELETE_PROOF_REQUIRED");
      // All note-scoped data is removed atomically; the content-free barrier survives.
      for (const name of ["versions","attachments","recovery"] as const) {
        const keys=await request(tx.objectStore(name).index("note").getAllKeys([who.userId,noteId]));
        for (const key of keys) await request(tx.objectStore(name).delete(key));
      }
      const preparations=await request<Preparation[]>(tx.objectStore("preparations").index("user").getAll(who.userId));
      for (const item of preparations) if (item.noteId===noteId) await request(tx.objectStore("preparations").delete([who.userId,item.id]));
      await request(tx.objectStore("documents").delete([who.userId,noteId]));
      await request(tx.objectStore("metadata").delete([who.userId,noteId]));
      await request(tx.objectStore("leases").delete([who.userId,noteId]));
      await request(tx.objectStore("summaries").delete([who.userId,noteId]));
    });
  }

  async installRestored(lease:Lease, preparationId:string, revision:number, content:ContentNode, history:Array<{content:ContentNode;contentSchemaVersion:number;createdAt:number;title:string}>) {
    const projection=projectLocalTitle(content); validateAndDeriveContent(projection.content,CURRENT_SCHEMA_VERSION);
    if (history.length>50) throw new LocalStoreError("LOCAL_HISTORY_LIMIT");
    for (const item of history) validateAndDeriveContent(item.content,item.contentSchemaVersion);
    return this.transaction("readwrite",async(tx,who)=>{
      await this.check(tx,who,lease);
      const preparations=tx.objectStore("preparations"), prep=await request<Preparation | undefined>(preparations.get([who.userId,preparationId]));
      if (!prep) throw new LocalStoreError("LOCAL_CREATION_MISMATCH");
      if (prep.noteId) {if(prep.noteId!==lease.noteId)throw new LocalStoreError("LOCAL_CREATION_MISMATCH");return;}
      const doc:LocalDocument={userId:who.userId,noteId:lease.noteId,content:projection.content,contentSchemaVersion:CURRENT_SCHEMA_VERSION,title:projection.title,sourceMetadata:{id:lease.noteId,folderId:prep.payload.folder_id,title:projection.title,pinned:false,starred:false,revision,updatedAt:Date.now(),deletedAt:null},localRevision:1,editSequence:0,updatedAt:Date.now(),serverRevision:revision,pendingSequence:0,acknowledgedSequence:0,needsTouch:0,fields:{}};
      await request(tx.objectStore("documents").add(doc)); await this.putSummary(tx,who,lease.noteId,doc.content);
      for (const item of history) await request(tx.objectStore("versions").add({...item,id:crypto.randomUUID(),userId:who.userId,noteId:lease.noteId,editSequence:0}));
      await this.references(tx,who,lease.noteId,doc.content);
      await request(preparations.put({...prep,noteId:lease.noteId,revision}));
    });
  }

  async renew(lease:Lease) {
    return this.transaction("readwrite",async(tx,who)=>{await this.check(tx,who,lease);const current={...lease,expiresAt:Date.now()+30000};await request(tx.objectStore("leases").put(current));return current;});
  }

  async metadataOnly(noteId:number,serverRevision:number) {
    return this.transaction("readwrite",async(tx,who)=>{
      await this.unlocked(tx,who);
      const store=tx.objectStore("metadata"), old=await request(store.get([who.userId,noteId]));
      if(!old)await request(store.add({userId:who.userId,noteId,serverRevision,pendingSequence:0,acknowledgedSequence:0,needsTouch:0,fields:{}}));
    });
  }

  async cancelRejectedDeletion(noteId:number,operationId:string) {
    return this.transaction("readwrite",async(tx,who)=>{
      await this.unlocked(tx,who);
      const store=tx.objectStore("barriers"),barrier=await request<Barrier | undefined>(store.get([who.userId,noteId]));
      const intent=await request<{rejected?:boolean;jobId?:string;noteId?:number} | undefined>(tx.objectStore("batches").get([who.userId,operationId]));
      if(!barrier?.deleted || barrier.operationId!==operationId || barrier.jobId || !intent?.rejected || intent.jobId || intent.noteId!==noteId)throw new LocalStoreError("LOCAL_DELETE_PROOF_REQUIRED");
      await request(store.put({userId:who.userId,noteId,generation:barrier.generation+1,deleted:false}));
      await request(tx.objectStore("batches").put({...intent,id:operationId,userId:who.userId,kind:"deletion",status:"cancelled"}));
    });
  }
  async bindDeletion(noteId:number,operationId:string,jobId:string) {
    return this.transaction("readwrite",async(tx,who)=>{
      const store=tx.objectStore("barriers"),barrier=await request<Barrier | undefined>(store.get([who.userId,noteId]));
      if(!barrier?.deleted || barrier.operationId!==operationId || barrier.jobId && barrier.jobId!==jobId)throw new LocalStoreError("LOCAL_DELETE_PROOF_REQUIRED");
      await request(store.put({...barrier,jobId}));
    });
  }
  async deleteBrowserCopy(noteId:number) {
    return this.transaction("readwrite",async(tx,who)=>{
      await this.unlocked(tx,who);
      const lease=await request<Lease | undefined>(tx.objectStore("leases").get([who.userId,noteId]));
      if(lease && lease.expiresAt>Date.now())throw new LocalStoreError("LOCAL_NOTE_BUSY");
      const old=await request<Barrier | undefined>(tx.objectStore("barriers").get([who.userId,noteId]));
      await request(tx.objectStore("barriers").put({userId:who.userId,noteId,generation:(old?.generation ?? 0)+1,deleted:true,operationId:crypto.randomUUID()}));
      for(const name of ["versions","attachments","recovery"] as const){const keys=await request(tx.objectStore(name).index("note").getAllKeys([who.userId,noteId]));for(const key of keys)await request(tx.objectStore(name).delete(key));}
      const preps=await request<Preparation[]>(tx.objectStore("preparations").index("user").getAll(who.userId));for(const prep of preps)if(prep.noteId===noteId)await request(tx.objectStore("preparations").delete([who.userId,prep.id]));
      for(const name of ["documents","metadata","leases","summaries"] as const)await request(tx.objectStore(name).delete([who.userId,noteId]));
    });
  }

  async recover(lease:Lease,recoveryId:string) {
    return this.transaction("readwrite",async(tx,who)=>{
      await this.check(tx,who,lease);
      const docs=tx.objectStore("documents"),recoveries=tx.objectStore("recovery"),note=await request<LocalDocument | undefined>(docs.get([who.userId,lease.noteId])),recovery=await request<Recovery | undefined>(recoveries.get([who.userId,recoveryId]));
      if(!note || !recovery || recovery.noteId!==note.noteId || recovery.generation!==lease.generation)throw new LocalStoreError("LOCAL_CONTENT_MISSING");
      if(note.localRevision!==recovery.localRevision)throw new LocalStoreError("LOCAL_REVISION_CONFLICT");
      const projection=projectLocalTitle(recovery.content);validateAndDeriveContent(projection.content,CURRENT_SCHEMA_VERSION);
      const protection=crypto.randomUUID(),versions=tx.objectStore("versions");
      await request(versions.add({userId:who.userId,id:protection,noteId:note.noteId,content:note.content,contentSchemaVersion:note.contentSchemaVersion,title:note.title,createdAt:Date.now(),editSequence:note.editSequence}));
      note.content=projection.content;note.contentSchemaVersion=CURRENT_SCHEMA_VERSION;note.localRevision++;note.editSequence=Math.max(note.editSequence+1,recovery.editSequence);note.needsTouch=note.editSequence;note.updatedAt=Date.now();
      if(note.title!==projection.title){note.title=projection.title;note.fields.title={sequence:++note.pendingSequence,value:projection.title};}
      await request(docs.put(note));await this.putSummary(tx,who,note.noteId,note.content);await request(recoveries.delete([who.userId,recoveryId]));
      const all=await request<LocalVersion[]>(versions.index("note").getAll([who.userId,note.noteId]));all.sort((a,b)=>b.createdAt-a.createdAt || b.id.localeCompare(a.id));for(const item of all.filter(row=>row.id!==protection).slice(49))await request(versions.delete([who.userId,item.id]));
      await this.references(tx,who,note.noteId,note.content);return note;
    });
  }

  async discardStaging(kind:"preparations" | "recovery" | "batches",id:string,confirmedCount?:number):Promise<number> {
    return this.transaction("readwrite",async(tx,who)=>{
      await this.unlocked(tx,who);
      const store=tx.objectStore(kind),record=await request<Record<string,unknown> | undefined>(store.get([who.userId,id]));
      if(!record)return 0;
      const targets:Array<{store:StoreName;key:IDBValidKey}>=[{store:kind,key:[who.userId,id]}];
      if(kind==="preparations") {
        if(record.noteId)throw new LocalStoreError("LOCAL_CREATION_MISMATCH");
        const attachments=await request<LocalAttachment[]>(tx.objectStore("attachments").index("note").getAll([who.userId,0]));
        for(const item of attachments)if(item.preparationId===id)targets.push({store:"attachments",key:[who.userId,item.id]});
      } else if(kind==="recovery") {
        const lease=await request<Lease | undefined>(tx.objectStore("leases").get([who.userId,Number(record.noteId)]));
        if(lease && lease.expiresAt>Date.now())throw new LocalStoreError("LOCAL_NOTE_BUSY");
      } else {
        if(record.kind!=="restore")throw new LocalStoreError("LOCAL_DELETE_PROOF_REQUIRED");
        await new Promise<void>((resolve,reject)=>{const cursor=store.index("user").openCursor(IDBKeyRange.only(who.userId));cursor.onerror=()=>reject(cursor.error);cursor.onsuccess=()=>{const row=cursor.result;if(!row){resolve();return;}if(row.value.batchId===id)targets.push({store:"batches",key:row.primaryKey});row.continue();};});
      }
      if(confirmedCount===undefined)return targets.length;
      if(confirmedCount!==targets.length)throw new LocalStoreError("LOCAL_STAGING_CHANGED");
      for(const item of targets)await request(tx.objectStore(item.store).delete(item.key));
      return targets.length;
    });
  }

}
