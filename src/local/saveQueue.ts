import type { ContentNode } from "../../shared/dto";
import { LocalDatabase, type Lease, type LocalDocument } from "./database";
import { uuidv7 } from "../api/client";
export type LocalSaveStatus = { local: "saved" | "saving" | "failed"; metadata: "synced" | "pending" | "failed"; error?: string };
export type MetadataTransport = (id: number, payload: Record<string,unknown>) => Promise<{applied_revision:number}>;
type NetworkError = Error & { status?:number; code?:string; retryAfter?:number; latest?:{revision:number} };
/** A queue owns only in-memory edits; the database owns fixed in-flight requests.
 * Stop/cancel never means success. Failed or locked buffers remain exportable. */
export class LocalNoteSaveQueue {
  private buffer: {sequence:number;content:ContentNode} | null = null;
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private deadline: ReturnType<typeof setTimeout> | undefined;
  private serial: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private sequence: number;
  private revision: number;
  private status: LocalSaveStatus = {local:"saved",metadata:"synced"};
  constructor(private db: LocalDatabase,private lease: Lease,note: Pick<LocalDocument,"editSequence" | "localRevision">,private send: MetadataTransport,private publish: (status: LocalSaveStatus) => void) {
    this.db=db.scoped();
    this.sequence=note.editSequence; this.revision=note.localRevision;
  }
  private update(value: Partial<LocalSaveStatus>) { this.status={...this.status,...value}; this.publish(this.status); }
  enqueue(content: ContentNode) {
    if (this.stopped) throw new Error("LOCAL_QUEUE_LOCKED");
    this.buffer={sequence:++this.sequence,content:structuredClone(content)};
    this.update({local:"saving"}); clearTimeout(this.debounce);
    this.debounce=setTimeout(()=>{ void this.persist().catch(()=>{}); },800);
    this.deadline ??=setTimeout(()=>{ void this.persist().catch(()=>{}); },3000);
  }
  private run<T>(fn:()=>Promise<T>):Promise<T> { const result=this.serial.then(fn); this.serial=result.catch(()=>{}); return result; }
  persist() {
    clearTimeout(this.debounce); clearTimeout(this.deadline); this.deadline=undefined;
    return this.run(async()=>{
      if (!this.buffer) return;
      if (this.stopped) throw new Error("LOCAL_QUEUE_LOCKED");
      const captured=this.buffer;
      try {
        const result=await this.db.save(this.lease,this.revision,captured.sequence,captured.content);
        this.revision=result.localRevision;
        if (this.buffer?.sequence === captured.sequence) this.buffer=null;
        this.update({local:this.buffer ? "saving" : "saved",metadata:"pending"});
      } catch (error) { this.update({local:"failed",error:(error as Error).message}); throw error; }
    });
  }
  async flush() { await this.persist(); return this.sync(true); }
  sync(includeTouch=false) {
    return this.run(async()=>{
      for (let attempt=0;attempt<=4;attempt++) {
        if (this.stopped) throw new Error("LOCAL_QUEUE_LOCKED");
        const flight=await this.db.prepareSync(this.lease,uuidv7(),includeTouch);
        if (!flight) { const note=await this.db.read(this.lease.noteId);this.update({metadata:note?.needsTouch?"pending":"synced"}); return; }
        await this.db.verifyWriter(this.lease);
        try {
          this.db.assertActive();const receipt=await this.send(this.lease.noteId,flight.payload);
          if (this.stopped) throw new Error("LOCAL_QUEUE_LOCKED");
          const note=await this.db.acknowledge(this.lease,flight.operationId,receipt.applied_revision);
          this.update({metadata:Object.keys(note.fields).length || note.needsTouch ? "pending" : "synced"});
          if(Object.keys(note.fields).length || includeTouch && note.needsTouch){attempt=-1;continue;}
          return;
        } catch (error) {
          const e=error as NetworkError;
          this.update({metadata:"failed",error:e.code ?? e.message});
          if (this.stopped) throw error;
          await this.db.verifyWriter(this.lease);
          if (e.status === 409 && e.code === "REVISION_CONFLICT" && e.latest && attempt<4) {
            await this.db.revisionConflict(this.lease,flight.operationId,e.latest.revision); continue;
          }
          if (attempt>=4 || e.status !== undefined && ![202,429,500,502,503,504].includes(e.status)) throw error;
          await new Promise(resolve=>setTimeout(resolve,Math.max(e.retryAfter ?? 0,Math.min(8000,500*2**attempt))));
        }
      }
    });
  }
  get localRevision() { return this.revision; }
  getUnsaved() { return this.buffer ? structuredClone(this.buffer) : null; }
  stop() { this.stopped=true; clearTimeout(this.debounce); clearTimeout(this.deadline); }
}
